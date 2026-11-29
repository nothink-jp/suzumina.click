/**
 * dlsite 作品のティア分類ユーティリティ（SPR-229 / SPR-418）
 *
 * 作品を new / volatile / stable に分け、run ごとに個別取得する作品ID（due-set）を絞り込む。
 *
 * | ティア | 条件 | 個別取得 |
 * | --- | --- | --- |
 * | new | works にまだ無い | 見つけた run |
 * | volatile | リリースから {@link VOLATILE_RELEASE_WINDOW_DAYS} 日以内 | 毎 run |
 * | stable | それ以外（セール中かどうかを問わない） | 1 日 1 回 + 検索結果で価格・割引率が変わった run |
 *
 * 「セール中」はティアの条件ではない（SPR-418 で外した）。価格とセールの変化は、作品ID の収集で取る
 * 検索結果（services/dlsite/search-listing.ts）で全作品ぶん見つけ、変わった作品だけをその run で取り直す。
 * セール中の作品を毎 run 取り直しても、更新があるのは約 2% だった（2026-11 実測）。
 *
 * ティア判定は既に取得済みの existingWorksMap のみを見て行い、追加の Firestore 読み取りは発生しない。
 * stable の「1 日 1 回」は、当日分 priceHistory の有無で決める（この読み取りは呼び出し側が
 * あらかじめバルク確認した結果を Set として受け取る。cf. endpoints/dlsite/run-unified-data-collection.ts）。
 */

import type { WorkDocument } from "@suzumina.click/shared-types";

export type WorkTier = "new" | "volatile" | "stable";

/**
 * volatile（毎 run 取得する「新しい作品」）とみなす、リリースからの日数。
 *
 * 30 日: DLsite では新作の鮮度は 4 週（28 日）で終わる、という判断（SPR-418・ユーザーの決定）。
 * 価格の変化は検索結果で見つけるので、この枠の役目は「評価・レビュー数などを 1 日 1 回より細かく追う」ことだけ。
 * 2026-11 までは 90 日だった。
 */
export const VOLATILE_RELEASE_WINDOW_DAYS = 30;

/**
 * releaseDateISO が基準日から直近 windowDays 日以内かどうかを判定する
 *
 * @param releaseDateISO ISO8601形式のリリース日時
 * @param windowDays 直近とみなす日数
 * @param today 基準日時（テスト容易性のため注入。JST/UTCどちらでも日数差分は変わらない）
 */
function isWithinRecentDays(
	releaseDateISO: string | undefined,
	windowDays: number,
	today: Date,
): boolean {
	if (!releaseDateISO) {
		// リリース日不明は情報不足であり、stable（低頻度）に倒すと更新機会を失うリスクが
		// あるため安全側（volatile）に倒す。本番実測ではreleaseDateISO欠損率は0%（2026-07-05確認）。
		return true;
	}

	const releaseDate = new Date(releaseDateISO);
	if (Number.isNaN(releaseDate.getTime())) {
		return true;
	}

	const diffDays = (today.getTime() - releaseDate.getTime()) / (1000 * 60 * 60 * 24);
	return diffDays <= windowDays;
}

/**
 * 既存作品情報からティアを判定する
 *
 * @param existing 既存のWorkDocument（`works` 不在なら undefined）
 * @param today 基準日時（テスト容易性のため注入）
 */
export function classifyWorkTier(existing: WorkDocument | undefined, today: Date): WorkTier {
	if (!existing) {
		return "new";
	}
	if (isWithinRecentDays(existing.releaseDateISO, VOLATILE_RELEASE_WINDOW_DAYS, today)) {
		return "volatile";
	}
	return "stable";
}

/**
 * 作品IDをティアへ一括分類する（各IDにつき classifyWorkTier は1回だけ呼ぶ）
 *
 * `getStableCandidateIds` と `classifyAndFilterStableTier` はこの結果（Map）を再利用する。
 * 呼び出し側で個別に分類し直すと同じ作品を2回ずつ分類することになるため、
 * 分類は必ずここで1回だけ行う。
 */
export function classifyWorkTiers(
	workIds: string[],
	existingWorksMap: Map<string, WorkDocument>,
	today: Date,
): Map<string, WorkTier> {
	const tiers = new Map<string, WorkTier>();
	for (const id of workIds) {
		tiers.set(id, classifyWorkTier(existingWorksMap.get(id), today));
	}
	return tiers;
}

/**
 * stable候補（= new/volatile以外）の作品IDを抽出する
 *
 * 呼び出し側（endpoints/dlsite/run-unified-data-collection.ts）はこの結果に対してのみ
 * `priceHistory/{today}` の存在確認をバルクで行う（stable候補以外は対象外にすることで
 * 無駄な読み取りを避ける）。
 *
 * @param workIds 対象の作品ID
 * @param tiers `classifyWorkTiers` で事前に計算したティア分類結果
 */
export function getStableCandidateIds(workIds: string[], tiers: Map<string, WorkTier>): string[] {
	return workIds.filter((id) => tiers.get(id) === "stable");
}

/** ティア別に振り分けた作品ID */
export interface TieredWorkIds {
	newIds: string[];
	volatileIds: string[];
	/** stable のうち当日分 priceHistory が不在 → 今回取得対象（1 日 1 回の取得） */
	stableDueIds: string[];
	/**
	 * stable のうち当日分 priceHistory は存在するが、検索結果で価格・割引率が保存値と違う、
	 * または検索結果から価格が読めなかった → 今回取得対象（SPR-418）。
	 * new / volatile / stableDue に当たる作品は含まない（そちらで取る）
	 */
	listingDueIds: string[];
	/** stable のうち当日分 priceHistory が存在し、検索結果でも変化が無い → 今回スキップ */
	stableSkippedIds: string[];
}

/**
 * 作品IDをティア別に分類し、stableティアは当日分priceHistoryの有無でdue/skipに振り分ける
 *
 * @param workIds 対象の全作品ID（scrape順）
 * @param tiers `classifyWorkTiers` で事前に計算したティア分類結果（`getStableCandidateIds` と
 *   同じ結果を再利用し、作品ごとの分類を2回行わない）
 * @param priceHistoryTodayExists 当日分 priceHistory が既に存在する作品IDの集合
 *   （`getStableCandidateIds` で絞った候補のみを対象にあらかじめバルク確認した結果を渡す）
 * @param listingRefetchIds 検索結果から「取り直すべき」と分かった作品IDの集合
 *   （価格・割引率が保存値と違う作品と、価格が読めなかった作品。読めない作品は取り直す側に倒す）
 */
export function classifyAndFilterStableTier(
	workIds: string[],
	tiers: Map<string, WorkTier>,
	priceHistoryTodayExists: Set<string>,
	listingRefetchIds: ReadonlySet<string>,
): TieredWorkIds {
	const newIds: string[] = [];
	const volatileIds: string[] = [];
	const stableDueIds: string[] = [];
	const listingDueIds: string[] = [];
	const stableSkippedIds: string[] = [];

	for (const workId of workIds) {
		// tiers に無い workId は呼び出し側の不整合（classifyWorkTiers に渡した workIds と
		// 異なる集合を渡した場合）。安全側（毎run取得＝new扱い）に倒し、stable-skipへの
		// 誤混入を防ぐ。
		const tier = tiers.get(workId) ?? "new";
		if (tier === "new") {
			newIds.push(workId);
		} else if (tier === "volatile") {
			volatileIds.push(workId);
		} else if (!priceHistoryTodayExists.has(workId)) {
			stableDueIds.push(workId);
		} else if (listingRefetchIds.has(workId)) {
			listingDueIds.push(workId);
		} else {
			stableSkippedIds.push(workId);
		}
	}

	return { newIds, volatileIds, stableDueIds, listingDueIds, stableSkippedIds };
}

/**
 * ティア分類の結果から、今回のrunで実際に取得すべき作品ID（due-set）を組み立てる
 *
 * 並び順は new → volatile → 検索結果で変化が分かった stable → 1 日 1 回の stable
 * （新作fast-lane・work-ordering.tsの意図を踏襲。変化が分かっている作品を、定例の取得より先に取る）。
 */
export function toDueWorkIds(tiered: TieredWorkIds): string[] {
	return [...tiered.newIds, ...tiered.volatileIds, ...tiered.listingDueIds, ...tiered.stableDueIds];
}
