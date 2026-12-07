/**
 * DLsite 統合データ収集のテスト（SPR-229: computeDueWorkIds / resolveCycleInfo /
 * runUnifiedDataCollectionWithReport 中心）
 *
 * computeDueWorkIds/resolveCycleInfoの単体テストに加え、runUnifiedDataCollectionWithReport（ジョブの入口が呼ぶ）を
 * 外部依存（Firestore・スクレイプ・DLsite API呼び出し・統合処理）を
 * モックしたうえで新規サイクル/継続run/週次フルスイープ/エラー経路について検証する。
 */

import type {
	CollectionMetadata,
	DLsiteApiResponse,
	WorkDocument,
} from "@suzumina.click/shared-types";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../infrastructure/database/firestore", () => {
	const updateMock = vi.fn().mockResolvedValue(undefined);
	const getMock = vi.fn().mockResolvedValue({ exists: false });
	const docRef = { update: updateMock, get: getMock, create: vi.fn() };
	const collection = vi.fn(() => ({ doc: vi.fn(() => docRef) }));
	// SPR-368: claimRunEvent（shared/run-metadata）が使うトランザクション
	const transaction = { get: vi.fn(), update: vi.fn(), set: vi.fn() };
	const runTransaction = vi.fn(async (fn: (tx: typeof transaction) => unknown) => fn(transaction));

	return {
		default: { collection, getAll: vi.fn(), runTransaction },
		Timestamp: {
			now: vi.fn(() => ({ seconds: 0, nanoseconds: 0 })),
			fromMillis: (ms: number) => ({ toMillis: () => ms }),
		},
		FieldValue: { delete: () => "__delete__" },
		__updateMock: updateMock,
		__getMock: getMock,
		__transaction: transaction,
	};
});

vi.mock("../../../services/price-history", () => ({
	bulkCheckPriceHistoryExistsToday: vi.fn().mockResolvedValue(new Set()),
	getJSTDate: vi.fn(() => "2026-07-05"),
	savePriceHistory: vi.fn(),
}));

vi.mock("../../../services/dlsite/work-id-collector", () => ({
	collectWorkListingForProduction: vi.fn(),
}));

vi.mock("../../../services/dlsite/dlsite-firestore", () => ({
	getExistingWorksMap: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock("../../../services/dlsite/individual-info-api-client", () => ({
	batchFetchIndividualInfo: vi.fn(),
}));

vi.mock("../../../services/dlsite/unified-data-processor", () => ({
	processBatchUnifiedDLsiteData: vi.fn(),
}));

vi.mock("../../../services/dlsite/creator-firestore", () => ({
	recomputeCreatorStats: vi.fn(),
}));

vi.mock("../../../services/dlsite/creator-recompute-queue", () => ({
	resetCreatorRecomputeQueue: vi.fn(),
	takeQueuedCreators: vi.fn(() => []),
}));

vi.mock("../../../services/dlsite/dlsite-read-metrics", () => ({
	resetDlsiteReadMetrics: vi.fn(),
	getDlsiteReadMetrics: vi.fn(() => ({})),
}));

vi.mock("../../../shared/logger", () => ({
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
}));

const { runUnifiedDataCollectionWithReport, WEEKLY_FULL_SWEEP_MODE } = await import(
	"../run-unified-data-collection-with-report"
);
const logger = vi.mocked(await import("../../../shared/logger"));
const { computeDueWorkIds, resolveCycleInfo } = await import("../run-unified-data-collection");
const { bulkCheckPriceHistoryExistsToday } = await import("../../../services/price-history");
const { collectWorkListingForProduction } = await import(
	"../../../services/dlsite/work-id-collector"
);

/**
 * 収集の結果を作る。`listings` を渡さなければ、価格はどの作品も読めなかった扱い（空）になる
 * ＝既存の作品は「読めなかったので個別に取り直す」側に倒れる。
 */
const collected = (workIds: string[], listings: [string, { price: number }][] = []) => ({
	workIds,
	listings: new Map(listings),
});
const { getExistingWorksMap } = await import("../../../services/dlsite/dlsite-firestore");
const { batchFetchIndividualInfo } = await import(
	"../../../services/dlsite/individual-info-api-client"
);
const { processBatchUnifiedDLsiteData } = await import(
	"../../../services/dlsite/unified-data-processor"
);
const firestoreMock = vi.mocked(await import("../../../infrastructure/database/firestore"));
const updateMock = (firestoreMock as unknown as { __updateMock: ReturnType<typeof vi.fn> })
	.__updateMock;
const getMetadataMock = (firestoreMock as unknown as { __getMock: ReturnType<typeof vi.fn> })
	.__getMock;
const transactionMock = (
	firestoreMock as unknown as {
		__transaction: Record<"get" | "update" | "set", ReturnType<typeof vi.fn>>;
	}
).__transaction;

function makeApiResponse(workno: string): DLsiteApiResponse {
	return { workno, work_name: `テスト作品${workno}`, price: 1000 } as unknown as DLsiteApiResponse;
}

/** ジョブの入口（jobs/run-job.ts）と同じ形で 1 回走らせる */
function runCollection(mode = "individual_info_api_unified"): Promise<boolean> {
	return runUnifiedDataCollectionWithReport({
		mode,
		trigger: { jobMode: "dlsite" },
		runId: "dlsite-test",
	});
}

function makeWork(overrides: Partial<WorkDocument> = {}): WorkDocument {
	return {
		productId: "RJ000000",
		releaseDateISO: "2020-01-01T00:00:00Z", // 十分に古い日付（デフォルトはstable）
		salesStatus: { isSale: false, isSoldOut: false },
		...overrides,
	} as WorkDocument;
}

function makeMetadata(overrides: Partial<CollectionMetadata> = {}): CollectionMetadata {
	return {
		lastFetchedAt: null,
		isInProgress: false,
		...overrides,
	} as CollectionMetadata;
}

/** volatile（リリースから 30 日以内）になる日付。computeDueWorkIds は実時刻で判定するので、実時刻から作る */
const RECENT_RELEASE_ISO = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();

/** 検索結果から「取り直すべき」と分かった作品が無い場合 */
const NO_LISTING_REFETCH: ReadonlySet<string> = new Set();

describe("computeDueWorkIds", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		delete process.env.DLSITE_TIER_FILTERING_ENABLED;
	});

	it("DLSITE_TIER_FILTERING_ENABLED=falseの場合、全件を対象にしtieredはnullになる", async () => {
		process.env.DLSITE_TIER_FILTERING_ENABLED = "false";
		const result = await computeDueWorkIds(
			["RJ001", "RJ002"],
			new Map(),
			false,
			NO_LISTING_REFETCH,
		);

		expect(result.dueWorkIds).toEqual(["RJ001", "RJ002"]);
		expect(result.tiered).toBeNull();
		expect(bulkCheckPriceHistoryExistsToday).not.toHaveBeenCalled();
	});

	it("通常runでは new/volatile/stable(due) のみをdue-setに含め、stable(skip)を除外する", async () => {
		const existingWorksMap = new Map<string, WorkDocument>([
			["RJ_STABLE_SKIP", makeWork({ productId: "RJ_STABLE_SKIP" })],
			["RJ_VOLATILE", makeWork({ productId: "RJ_VOLATILE", releaseDateISO: RECENT_RELEASE_ISO })],
		]);
		vi.mocked(bulkCheckPriceHistoryExistsToday).mockResolvedValue(new Set(["RJ_STABLE_SKIP"]));

		const result = await computeDueWorkIds(
			["RJ_NEW", "RJ_VOLATILE", "RJ_STABLE_SKIP"],
			existingWorksMap,
			false,
			NO_LISTING_REFETCH,
		);

		expect(result.dueWorkIds).toEqual(["RJ_NEW", "RJ_VOLATILE"]);
		expect(result.tiered?.stableSkippedIds).toEqual(["RJ_STABLE_SKIP"]);
	});

	it("1 サイクルの件数に上限を掛けない（日付が変わった最初の run は stable を全件取る＝SPR-418）", async () => {
		const stableIds = Array.from({ length: 600 }, (_, i) => `RJ_S${i}`);
		vi.mocked(bulkCheckPriceHistoryExistsToday).mockResolvedValue(new Set());

		const result = await computeDueWorkIds(
			stableIds,
			new Map(stableIds.map((id) => [id, makeWork({ productId: id })] as const)),
			false,
			NO_LISTING_REFETCH,
		);

		expect(result.dueWorkIds).toHaveLength(600);
		expect(result.tiered?.stableDueIds).toHaveLength(600);
	});

	it("当日分を取得済みの stable でも、検索結果で取り直すべきと分かった作品は due-set に入れる（SPR-418）", async () => {
		const existingWorksMap = new Map<string, WorkDocument>([
			["RJ_CHANGED", makeWork({ productId: "RJ_CHANGED" })],
			["RJ_UNCHANGED", makeWork({ productId: "RJ_UNCHANGED" })],
		]);
		vi.mocked(bulkCheckPriceHistoryExistsToday).mockResolvedValue(
			new Set(["RJ_CHANGED", "RJ_UNCHANGED"]),
		);

		const result = await computeDueWorkIds(
			["RJ_CHANGED", "RJ_UNCHANGED"],
			existingWorksMap,
			false,
			new Set(["RJ_CHANGED"]),
		);

		expect(result.dueWorkIds).toEqual(["RJ_CHANGED"]);
		expect(result.tiered?.listingDueIds).toEqual(["RJ_CHANGED"]);
		expect(result.tiered?.stableSkippedIds).toEqual(["RJ_UNCHANGED"]);
		expect(logger.info).toHaveBeenCalledWith(
			"ティア差分due-set計算完了(SPR-229 Stage②)",
			expect.objectContaining({ listing_due: 1, stable_skip: 1 }),
		);
	});

	it("forceFullSweep=trueの場合、stable(skip)も含め全件をdue-setにするがtieredは計算する", async () => {
		const existingWorksMap = new Map<string, WorkDocument>([
			["RJ_STABLE_SKIP", makeWork({ productId: "RJ_STABLE_SKIP" })],
		]);
		vi.mocked(bulkCheckPriceHistoryExistsToday).mockResolvedValue(new Set(["RJ_STABLE_SKIP"]));

		const result = await computeDueWorkIds(
			["RJ_NEW", "RJ_STABLE_SKIP"],
			existingWorksMap,
			true,
			NO_LISTING_REFETCH,
		);

		expect(result.dueWorkIds).toEqual(["RJ_NEW", "RJ_STABLE_SKIP"]);
		expect(result.tiered?.stableSkippedIds).toEqual(["RJ_STABLE_SKIP"]);
	});

	it("bulkCheckPriceHistoryExistsTodayにはstable候補のみを渡す（new/volatileは対象外）", async () => {
		const existingWorksMap = new Map<string, WorkDocument>([
			["RJ_VOLATILE", makeWork({ productId: "RJ_VOLATILE", releaseDateISO: RECENT_RELEASE_ISO })],
			["RJ_STABLE", makeWork({ productId: "RJ_STABLE" })],
		]);
		vi.mocked(bulkCheckPriceHistoryExistsToday).mockResolvedValue(new Set());

		await computeDueWorkIds(
			["RJ_NEW", "RJ_VOLATILE", "RJ_STABLE"],
			existingWorksMap,
			false,
			NO_LISTING_REFETCH,
		);

		expect(bulkCheckPriceHistoryExistsToday).toHaveBeenCalledWith(["RJ_STABLE"], "2026-07-05");
	});
});

describe("resolveCycleInfo（継続run分岐）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("継続run中はティア再判定をせず、保存済みallWorkIdsをそのまま使う", async () => {
		const metadata = makeMetadata({ isFullSweepCycle: false });
		const continuationInfo = {
			isContinuation: true as const,
			allWorkIds: ["RJ001", "RJ002"],
			startBatch: 1,
		};

		const result = await resolveCycleInfo(metadata, continuationInfo, false);

		expect(result?.allWorkIds).toEqual(["RJ001", "RJ002"]);
		expect(result?.startBatch).toBe(1);
		expect(result?.wouldSkipStableIds).toBeUndefined();
	});

	it("継続run中でisFullSweepCycleかつfullSweepWouldSkipWorkIdsがあればwouldSkipStableIdsを復元する", async () => {
		const metadata = makeMetadata({
			isFullSweepCycle: true,
			fullSweepWouldSkipWorkIds: ["RJ_STABLE_SKIP"],
		});
		const continuationInfo = {
			isContinuation: true as const,
			allWorkIds: ["RJ001"],
			startBatch: 0,
		};

		const result = await resolveCycleInfo(metadata, continuationInfo, false);

		expect(result?.wouldSkipStableIds).toEqual(new Set(["RJ_STABLE_SKIP"]));
	});

	it("週次フルスイープが継続run中に発火した場合、pendingFullSweepをFirestoreに記録し前サイクルのまま継続する", async () => {
		const metadata = makeMetadata({ isFullSweepCycle: false });
		const continuationInfo = {
			isContinuation: true as const,
			allWorkIds: ["RJ001"],
			startBatch: 0,
		};

		const result = await resolveCycleInfo(metadata, continuationInfo, true);

		// 前サイクル（tieredモード）のまま継続する = 週次フルスイープはこのrunには反映されない
		expect(result?.allWorkIds).toEqual(["RJ001"]);
		// ただし次の新規サイクルで拾い直せるようpendingFullSweep:trueが書き込まれる
		expect(updateMock).toHaveBeenCalledWith(expect.objectContaining({ pendingFullSweep: true }));
	});

	it("週次フルスイープでなければpendingFullSweepは書き込まれない", async () => {
		const metadata = makeMetadata();
		const continuationInfo = {
			isContinuation: true as const,
			allWorkIds: ["RJ001"],
			startBatch: 0,
		};

		await resolveCycleInfo(metadata, continuationInfo, false);

		expect(updateMock).not.toHaveBeenCalled();
	});
});

describe("runUnifiedDataCollectionWithReport（入口から本体まで）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getMetadataMock.mockResolvedValue({ exists: false });
		transactionMock.get.mockResolvedValue({ exists: false });
		vi.mocked(bulkCheckPriceHistoryExistsToday).mockResolvedValue(new Set());
		vi.mocked(getExistingWorksMap).mockResolvedValue(new Map());
		vi.mocked(processBatchUnifiedDLsiteData).mockImplementation(async (apiResponses) =>
			apiResponses.map((r) => ({
				workId: r.workno ?? "UNKNOWN",
				success: true,
				updates: { work: true, circle: true, creators: true, priceHistory: true },
				errors: [],
			})),
		);
	});

	it("新規サイクルで全件newの場合、収集した作品を全件取得・処理して正常完了する", async () => {
		vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001", "RJ002"]));
		vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
			results: new Map([
				["RJ001", makeApiResponse("RJ001")],
				["RJ002", makeApiResponse("RJ002")],
			]),
			failedWorkIds: [],
		});

		await runCollection();

		expect(collectWorkListingForProduction).toHaveBeenCalledTimes(1);
		expect(batchFetchIndividualInfo).toHaveBeenCalledWith(["RJ001", "RJ002"], expect.any(Object));
		expect(processBatchUnifiedDLsiteData).toHaveBeenCalled();
		// 完走後、batchProcessingModeがfalseへ戻される（finalizeCompletedProcessing）
		expect(updateMock).toHaveBeenCalledWith(
			expect.objectContaining({ batchProcessingMode: false }),
		);
	});

	it("既存作品の取得に失敗したら、どの作品も処理・書き込みせず run を失敗にする（SPR-346）", async () => {
		vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001", "RJ002"]));
		vi.mocked(getExistingWorksMap).mockRejectedValue(new Error("既存作品データの取得に失敗"));

		await runCollection();

		expect(batchFetchIndividualInfo).not.toHaveBeenCalled();
		expect(processBatchUnifiedDLsiteData).not.toHaveBeenCalled();
		expect(updateMock).toHaveBeenCalledWith(
			expect.objectContaining({ isInProgress: false, lastError: expect.any(String) }),
		);
	});

	describe("stableかつ当日分priceHistoryが既にある作品（SPR-418）", () => {
		const stableWork = {
			productId: "RJ_STABLE_SKIP",
			releaseDateISO: "2020-01-01T00:00:00Z",
			price: { current: 1100, currency: "JPY" },
			salesStatus: { isSale: false, isSoldOut: false },
		} as WorkDocument;

		function setup(listings: [string, { price: number }][]) {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(
				collected(["RJ_NEW", "RJ_STABLE_SKIP"], listings),
			);
			vi.mocked(getExistingWorksMap).mockResolvedValue(new Map([["RJ_STABLE_SKIP", stableWork]]));
			vi.mocked(bulkCheckPriceHistoryExistsToday).mockResolvedValue(new Set(["RJ_STABLE_SKIP"]));
			vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
				results: new Map([["RJ_NEW", makeApiResponse("RJ_NEW")]]),
				failedWorkIds: [],
			});
		}

		it("検索結果の価格が保存値と同じなら、due-setから除外される", async () => {
			setup([["RJ_STABLE_SKIP", { price: 1100 }]]);

			await runCollection();

			expect(batchFetchIndividualInfo).toHaveBeenCalledWith(["RJ_NEW"], expect.any(Object));
		});

		it("検索結果の価格が保存値と違えば、その run で取り直す", async () => {
			setup([["RJ_STABLE_SKIP", { price: 550 }]]);

			await runCollection();

			expect(batchFetchIndividualInfo).toHaveBeenCalledWith(
				["RJ_NEW", "RJ_STABLE_SKIP"],
				expect.any(Object),
			);
		});

		it("検索結果から価格が読めなければ、取り直す側に倒す（HTML の形が変わっても取り損ねない）", async () => {
			setup([]);

			await runCollection();

			expect(batchFetchIndividualInfo).toHaveBeenCalledWith(
				["RJ_NEW", "RJ_STABLE_SKIP"],
				expect.any(Object),
			);
		});
	});

	it("週次フルスイープ（mode=weekly_full_sweep）ではstable(skip)相当も含め全件を取得する", async () => {
		const existingWorksMap = new Map<string, WorkDocument>([
			[
				"RJ_STABLE_SKIP",
				{
					productId: "RJ_STABLE_SKIP",
					releaseDateISO: "2020-01-01T00:00:00Z",
					salesStatus: { isSale: false, isSoldOut: false },
				} as WorkDocument,
			],
		]);
		vi.mocked(collectWorkListingForProduction).mockResolvedValue(
			collected(["RJ_NEW", "RJ_STABLE_SKIP"]),
		);
		vi.mocked(getExistingWorksMap).mockResolvedValue(existingWorksMap);
		vi.mocked(bulkCheckPriceHistoryExistsToday).mockResolvedValue(new Set(["RJ_STABLE_SKIP"]));
		vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
			results: new Map([
				["RJ_NEW", makeApiResponse("RJ_NEW")],
				["RJ_STABLE_SKIP", makeApiResponse("RJ_STABLE_SKIP")],
			]),
			failedWorkIds: [],
		});

		await runCollection(WEEKLY_FULL_SWEEP_MODE);

		// 週次フルスイープなのでstable-skip相当も含め全件取得する
		const [calledWorkIds] = vi.mocked(batchFetchIndividualInfo).mock.calls[0] ?? [];
		expect(calledWorkIds).toEqual(expect.arrayContaining(["RJ_NEW", "RJ_STABLE_SKIP"]));
	});

	it("継続run（batchProcessingMode=true）では作品ID収集をスキップし保存済みバッチを再開する", async () => {
		getMetadataMock.mockResolvedValue({
			exists: true,
			data: () => ({
				isInProgress: true,
				batchProcessingMode: true,
				allWorkIds: ["RJ001"],
				currentBatch: 0,
				totalBatches: 1,
			}),
		});
		vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
			results: new Map([["RJ001", makeApiResponse("RJ001")]]),
			failedWorkIds: [],
		});

		await runCollection();

		expect(collectWorkListingForProduction).not.toHaveBeenCalled();
		expect(batchFetchIndividualInfo).toHaveBeenCalledWith(["RJ001"], expect.any(Object));
	});

	it("作品ID収集が失敗した場合、runを中断しエラーを記録する（例外を投げない）", async () => {
		vi.mocked(collectWorkListingForProduction).mockRejectedValue(new Error("scrape failed"));

		await expect(runCollection()).resolves.toBe(false);

		expect(batchFetchIndividualInfo).not.toHaveBeenCalled();
	});

	describe("レート制限（SPR-408）", () => {
		it("1件も取れず、待つ時間も無いまま終えても「APIレスポンスなし」（全面停止アラートの契約）は出さない", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001"]));
			// Retry-After が予算（54 分）より長い＝待たずに終える
			vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
				results: new Map(),
				failedWorkIds: [],
				interruption: { reason: "rate_limit", retryAfterSeconds: 3600, skippedWorkIds: ["RJ001"] },
			});

			await runCollection();

			expect(batchFetchIndividualInfo).toHaveBeenCalledTimes(1);
			expect(processBatchUnifiedDLsiteData).not.toHaveBeenCalled();
			expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("APIレスポンスなし"));
			expect(logger.info).toHaveBeenCalledWith(
				"DLsite レート制限: 待てないため run を終了（回数の上限か残り時間）",
				expect.objectContaining({ batchNumber: 1, retryAfterSeconds: 3600 }),
			);
			// 次の run が同じバッチからやり直す
			expect(updateMock).toHaveBeenCalledWith(
				expect.objectContaining({ currentBatch: 0, lastError: "レート制限により中断" }),
			);
		});
	});

	describe("API 取得の締め切り（SPR-319）", () => {
		it("取得に run 起動時刻 + 55 分 の締め切りを渡す", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001"]));
			vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
				results: new Map([["RJ001", makeApiResponse("RJ001")]]),
				failedWorkIds: [],
			});
			const before = Date.now();

			await runCollection();

			const [, options] = vi.mocked(batchFetchIndividualInfo).mock.calls[0] ?? [];
			expect(options?.deadlineAt).toBeGreaterThanOrEqual(before + 55 * 60_000);
			expect(options?.deadlineAt).toBeLessThanOrEqual(Date.now() + 55 * 60_000);
		});

		it("締め切りで打ち切られたら cursor を進めずに中断し、レート制限のアラートは出さない", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001", "RJ002"]));
			vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
				results: new Map([["RJ001", makeApiResponse("RJ001")]]),
				failedWorkIds: [],
				interruption: { reason: "deadline", skippedWorkIds: ["RJ002"] },
			});

			await runCollection();

			// 取れた分は保存する
			expect(processBatchUnifiedDLsiteData).toHaveBeenCalledWith(
				[makeApiResponse("RJ001")],
				expect.any(Object),
			);
			expect(logger.warn).toHaveBeenCalledWith(
				"API取得の締め切りにより run を中断",
				expect.objectContaining({ batchNumber: 1, totalBatches: 1 }),
			);
			// 次の run が同じバッチからやり直す
			expect(updateMock).toHaveBeenCalledWith(
				expect.objectContaining({ currentBatch: 0, lastError: "API取得の締め切りにより中断" }),
			);
			expect(logger.info).not.toHaveBeenCalledWith("全バッチ処理完了", expect.anything());
		});
	});

	describe("runUnifiedDataCollectionWithReport（開始・完了のログと戻り値。SPR-415）", () => {
		it("成功したら true を返し、開始ログに起動元の情報を載せる", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001"]));
			vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
				results: new Map([["RJ001", makeApiResponse("RJ001")]]),
				failedWorkIds: [],
			});

			const ok = await runUnifiedDataCollectionWithReport({
				mode: "individual_info_api_unified",
				trigger: { jobMode: "dlsite", execution: "dlsite-abc" },
				runId: "dlsite-abc",
			});

			expect(ok).toBe(true);
			// 「統合データ収集開始」は dlsite_run_started メトリクスの契約。文言とキーを変えない
			expect(logger.info).toHaveBeenCalledWith(
				"統合データ収集開始",
				expect.objectContaining({
					jobMode: "dlsite",
					execution: "dlsite-abc",
					mode: "individual_info_api_unified",
					週次フルスイープ: false,
				}),
			);
		});

		it("mode が weekly_full_sweep なら週次フルスイープとして走らせる", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001"]));
			vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
				results: new Map([["RJ001", makeApiResponse("RJ001")]]),
				failedWorkIds: [],
			});

			await runUnifiedDataCollectionWithReport({
				mode: WEEKLY_FULL_SWEEP_MODE,
				trigger: {},
				runId: "run-1",
			});

			expect(logger.info).toHaveBeenCalledWith(
				"統合データ収集開始",
				expect.objectContaining({ 週次フルスイープ: true }),
			);
		});

		it("run が失敗したら false を返す（例外は投げない。Jobs は終了コードに使う）", async () => {
			vi.mocked(collectWorkListingForProduction).mockRejectedValue(new Error("scrape failed"));

			await expect(
				runUnifiedDataCollectionWithReport({
					mode: undefined,
					trigger: {},
					runId: "run-1",
				}),
			).resolves.toBe(false);
		});
	});

	describe("レート制限を待って続ける（SPR-417）", () => {
		const jobRun = {
			mode: "individual_info_api_unified",
			trigger: { jobMode: "dlsite" },
			runId: "dlsite-abc",
		};

		beforeEach(() => {
			vi.useFakeTimers();
			return () => vi.useRealTimers();
		});

		it("Retry-After のぶん待ち、取れていない作品だけを取り直して、サイクルを完了する", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(
				collected(["RJ001", "RJ002", "RJ003"]),
			);
			vi.mocked(batchFetchIndividualInfo)
				.mockResolvedValueOnce({
					results: new Map([["RJ001", makeApiResponse("RJ001")]]),
					failedWorkIds: [],
					interruption: {
						reason: "rate_limit",
						retryAfterSeconds: 1800,
						skippedWorkIds: ["RJ002", "RJ003"],
					},
				})
				.mockResolvedValueOnce({
					results: new Map([
						["RJ002", makeApiResponse("RJ002")],
						["RJ003", makeApiResponse("RJ003")],
					]),
					failedWorkIds: [],
				});

			const run = runUnifiedDataCollectionWithReport(jobRun);
			// 待つのは Retry-After + 余裕 5 秒。その手前では取り直さない
			await vi.advanceTimersByTimeAsync(1_804_000);
			expect(batchFetchIndividualInfo).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(2_000);
			await expect(run).resolves.toBe(true);

			expect(vi.mocked(batchFetchIndividualInfo).mock.calls[1]?.[0]).toEqual(["RJ002", "RJ003"]);
			expect(logger.info).toHaveBeenCalledWith(
				"DLsite レート制限のため待機",
				expect.objectContaining({
					batchNumber: 1,
					retryAfterSeconds: 1800,
					waitSeconds: 1805,
					waitCount: 1,
					remainingInBatch: 2,
				}),
			);
			expect(logger.info).toHaveBeenCalledWith("全バッチ処理完了", expect.anything());
			expect(logger.info).toHaveBeenCalledWith(
				"DLsite run の集計",
				expect.objectContaining({
					apiCalls: 3,
					worksFetched: 3,
					worksUpdated: 3,
					stopReason: "completed",
					rateLimitWaits: 1,
					rateLimitWaitSeconds: 1805,
				}),
			);
		});

		it("Retry-After が無ければ既定の 300 秒、短すぎれば下限の 30 秒を待つ", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001"]));
			vi.mocked(batchFetchIndividualInfo)
				.mockResolvedValueOnce({
					results: new Map(),
					failedWorkIds: [],
					interruption: { reason: "rate_limit", skippedWorkIds: ["RJ001"] },
				})
				.mockResolvedValueOnce({
					results: new Map(),
					failedWorkIds: [],
					interruption: { reason: "rate_limit", retryAfterSeconds: 2, skippedWorkIds: ["RJ001"] },
				})
				.mockResolvedValueOnce({
					results: new Map([["RJ001", makeApiResponse("RJ001")]]),
					failedWorkIds: [],
				});

			const run = runUnifiedDataCollectionWithReport(jobRun);
			await vi.advanceTimersByTimeAsync(305_000 + 35_000);
			await expect(run).resolves.toBe(true);

			expect(logger.info).toHaveBeenCalledWith(
				"DLsite レート制限のため待機",
				expect.objectContaining({ waitSeconds: 305, waitCount: 1 }),
			);
			expect(logger.info).toHaveBeenCalledWith(
				"DLsite レート制限のため待機",
				expect.objectContaining({ waitSeconds: 35, waitCount: 2 }),
			);
		});

		it("取り直した数件が全部 取得失敗でも「APIレスポンスなし」（全面停止アラートの契約）は出さない", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001", "RJ002"]));
			vi.mocked(batchFetchIndividualInfo)
				.mockResolvedValueOnce({
					results: new Map([["RJ001", makeApiResponse("RJ001")]]),
					failedWorkIds: [],
					interruption: { reason: "rate_limit", retryAfterSeconds: 60, skippedWorkIds: ["RJ002"] },
				})
				// 取り直した 1 件は削除済みの作品（素の 404）。バッチが全滅したわけではない
				.mockResolvedValueOnce({ results: new Map(), failedWorkIds: ["RJ002"] });

			const run = runUnifiedDataCollectionWithReport(jobRun);
			await vi.advanceTimersByTimeAsync(65_000);
			await expect(run).resolves.toBe(true);

			expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("APIレスポンスなし"));
			expect(updateMock).not.toHaveBeenCalledWith(
				expect.objectContaining({ lastError: "APIレスポンスなし" }),
			);
			// バッチは完了扱い（cursor を進める）。失敗した件数は WARN に残す
			expect(logger.warn).toHaveBeenCalledWith("バッチ 1: 1件の取得失敗");
			expect(logger.info).toHaveBeenCalledWith("全バッチ処理完了", expect.anything());
			expect(logger.info).toHaveBeenCalledWith(
				"DLsite run の集計",
				// 取り直した 1 件は失敗。試した 2 件のうち、取得できたのは 1 件
				expect.objectContaining({
					apiCalls: 2,
					worksFetched: 1,
					worksUpdated: 1,
					stopReason: "completed",
				}),
			);
		});

		it("待つ時間が残っていなければ、cursor を進めずに正常終了する（続きは次の実行）", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001", "RJ002"]));
			vi.mocked(batchFetchIndividualInfo)
				.mockResolvedValueOnce({
					results: new Map(),
					failedWorkIds: [],
					interruption: {
						reason: "rate_limit",
						retryAfterSeconds: 1800,
						skippedWorkIds: ["RJ001", "RJ002"],
					},
				})
				// 30 分待ったあとの残りは 24 分弱。次の 30 分は待てない
				.mockResolvedValueOnce({
					results: new Map([["RJ001", makeApiResponse("RJ001")]]),
					failedWorkIds: [],
					interruption: {
						reason: "rate_limit",
						retryAfterSeconds: 1800,
						skippedWorkIds: ["RJ002"],
					},
				});

			const run = runUnifiedDataCollectionWithReport(jobRun);
			await vi.advanceTimersByTimeAsync(1_805_000);
			await expect(run).resolves.toBe(true);

			expect(batchFetchIndividualInfo).toHaveBeenCalledTimes(2);
			expect(logger.info).toHaveBeenCalledWith(
				"DLsite レート制限: 待てないため run を終了（回数の上限か残り時間）",
				expect.objectContaining({ batchNumber: 1, retryAfterSeconds: 1800 }),
			);
			expect(updateMock).toHaveBeenCalledWith(
				expect.objectContaining({ currentBatch: 0, lastError: "レート制限により中断" }),
			);
			expect(logger.info).not.toHaveBeenCalledWith("全バッチ処理完了", expect.anything());
			expect(logger.info).toHaveBeenCalledWith(
				"DLsite run の集計",
				expect.objectContaining({
					apiCalls: 1,
					worksFetched: 1,
					stopReason: "rate_limit",
					rateLimitWaits: 1,
				}),
			);
		});

		it("全件が取得失敗の run は、試した件数（apiCalls）があっても worksFetched は 0（進捗に数えない）", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001", "RJ002"]));
			vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
				results: new Map(),
				failedWorkIds: ["RJ001", "RJ002"],
			});

			await runUnifiedDataCollectionWithReport(jobRun);

			// dlsite_fetch_progress（terraform）は worksFetched>0 の run を数える
			expect(logger.info).toHaveBeenCalledWith(
				"DLsite run の集計",
				expect.objectContaining({ apiCalls: 2, worksFetched: 0 }),
			);
		});
	});

	describe("実行の重なり（「実行中」の印。SPR-417）", () => {
		const otherRunLock = {
			exists: true,
			data: () => ({
				isInProgress: true,
				lastFetchedAt: null,
				runLock: { holder: "other-run", expiresAt: { toMillis: () => Date.now() + 60_000 } },
			}),
		};
		const jobRun = {
			mode: "individual_info_api_unified",
			trigger: { execution: "dlsite-abc" },
			runId: "dlsite-abc",
		};

		it("印を取ってから走り、終わったら自分の印を消す", async () => {
			vi.mocked(collectWorkListingForProduction).mockResolvedValue(collected(["RJ001"]));
			vi.mocked(batchFetchIndividualInfo).mockResolvedValue({
				results: new Map([["RJ001", makeApiResponse("RJ001")]]),
				failedWorkIds: [],
			});
			// 1 回目（取る）は印なし、2 回目（消す）は自分の印が残っている
			transactionMock.get.mockResolvedValueOnce({ exists: false }).mockResolvedValueOnce({
				exists: true,
				data: () => ({ runLock: { holder: "dlsite-abc", expiresAt: { toMillis: () => 0 } } }),
			});

			await expect(runUnifiedDataCollectionWithReport(jobRun)).resolves.toBe(true);

			expect(transactionMock.set).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ runLock: expect.objectContaining({ holder: "dlsite-abc" }) }),
			);
			expect(transactionMock.update).toHaveBeenCalledWith(expect.anything(), {
				runLock: "__delete__",
			});
		});

		it("ほかの実行が進行中なら、何も走らせず・開始ログも出さずに正常終了する", async () => {
			transactionMock.get.mockResolvedValue(otherRunLock);

			await expect(runUnifiedDataCollectionWithReport(jobRun)).resolves.toBe(true);

			expect(collectWorkListingForProduction).not.toHaveBeenCalled();
			expect(logger.info).not.toHaveBeenCalledWith("統合データ収集開始", expect.anything());
			expect(logger.warn).toHaveBeenCalledWith(
				"別の実行が進行中のため統合データ収集をスキップ",
				expect.objectContaining({ execution: "dlsite-abc" }),
			);
			// 通常の run は pendingFullSweep を立てない。ほかの実行の印も消さない
			expect(updateMock).not.toHaveBeenCalled();
			expect(transactionMock.update).not.toHaveBeenCalled();
		});

		it("飛ばしたのが週次フルスイープなら pendingFullSweep を立てる（その週の分を消さない）", async () => {
			transactionMock.get.mockResolvedValue(otherRunLock);

			await expect(
				runUnifiedDataCollectionWithReport({ ...jobRun, mode: WEEKLY_FULL_SWEEP_MODE }),
			).resolves.toBe(true);

			expect(collectWorkListingForProduction).not.toHaveBeenCalled();
			expect(updateMock).toHaveBeenCalledWith({ pendingFullSweep: true });
		});

		it("pendingFullSweep を立てられなかったら false（失敗として残す）", async () => {
			transactionMock.get.mockResolvedValue(otherRunLock);
			updateMock.mockRejectedValueOnce(new Error("UNAVAILABLE"));

			await expect(
				runUnifiedDataCollectionWithReport({ ...jobRun, mode: WEEKLY_FULL_SWEEP_MODE }),
			).resolves.toBe(false);
		});

		it("run が失敗しても印は消す", async () => {
			vi.mocked(collectWorkListingForProduction).mockRejectedValue(new Error("scrape failed"));
			transactionMock.get.mockResolvedValueOnce({ exists: false }).mockResolvedValueOnce({
				exists: true,
				data: () => ({ runLock: { holder: "dlsite-abc", expiresAt: { toMillis: () => 0 } } }),
			});

			await expect(runUnifiedDataCollectionWithReport(jobRun)).resolves.toBe(false);

			expect(transactionMock.update).toHaveBeenCalledWith(expect.anything(), {
				runLock: "__delete__",
			});
		});
	});
});
