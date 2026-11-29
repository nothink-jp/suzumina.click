/**
 * DLsite の検索結果（作品 ID の収集で取っている HTML）から、作品ごとの価格と割引率を読む（SPR-418）
 *
 * 目的: 個別取得（Individual Info API）をせずに、価格の変更とセールの開始・終了を見つける。
 * 検索結果は 1 回の収集（約 24 リクエスト）で全作品ぶん手に入る。個別取得は 1 作品 1 リクエスト。
 *
 * 正本は works ドキュメント（個別取得の結果）。ここで読む値は「個別に取り直すべきか」を決める
 * 手がかりで、works へは書かない。
 *
 * HTML の形は DLsite の都合で変わる。読めなかった作品は結果に入れない（呼び出し側が「読めなかった」
 * として扱えるようにする）。推測で値を作らない。
 */

import type { WorkDocument } from "@suzumina.click/shared-types";

/** 検索結果 1 件から読めた価格の情報 */
export interface SearchListingItem {
	/** 現在の価格（円）。個別取得の `price` と同じ値 */
	price: number;
	/** 割引前の価格（円）。割引が無ければ undefined。個別取得の `official_price` と同じ値 */
	originalPrice?: number;
	/** 割引率（%）。割引が無ければ undefined。個別取得の `discount_rate` と同じ値 */
	discountRate?: number;
}

/** 作品 1 件ぶんの HTML の始まり。作品 ID もここから読む */
const LISTING_ITEM_START = /data-list_item_product_id="(RJ\d{6,8})"/g;
/** 現在価格ブロック本体（この中だけから現在価格を読む） */
const CURRENT_PRICE = /<span class="work_price\s*">([\s\S]*?)<\/span>/;
/** 現在価格ブロック内の価格数字 */
const CURRENT_PRICE_BASE = /class="work_price_base">([\d,]+)</;
/** 割引前の価格（取り消し線） */
const ORIGINAL_PRICE = /<span class="strike\s*">[\s\S]*?class="work_price_base">([\d,]+)</;
/** 割引率 */
const DISCOUNT_RATE = /type_sale">(\d{1,3})%OFF</;

function parseYen(text: string | undefined): number | undefined {
	if (text === undefined) return undefined;
	const value = Number(text.replaceAll(",", ""));
	return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseListingItem(itemHtml: string): SearchListingItem | undefined {
	const currentPriceHtml = CURRENT_PRICE.exec(itemHtml)?.[1];
	const price = parseYen(
		currentPriceHtml === undefined ? undefined : CURRENT_PRICE_BASE.exec(currentPriceHtml)?.[1],
	);
	if (price === undefined) return undefined;

	const rateText = DISCOUNT_RATE.exec(itemHtml)?.[1];
	const discountRate = rateText === undefined ? undefined : Number(rateText);
	return {
		price,
		originalPrice: parseYen(ORIGINAL_PRICE.exec(itemHtml)?.[1]),
		discountRate: discountRate !== undefined && discountRate > 0 ? discountRate : undefined,
	};
}

/**
 * 検索結果の HTML から、作品 ID → 価格の情報 を読む
 *
 * 価格が読めなかった作品は、返す Map に入らない。
 */
export function parseSearchListing(html: string): Map<string, SearchListingItem> {
	const listings = new Map<string, SearchListingItem>();
	const starts = [...html.matchAll(LISTING_ITEM_START)];

	for (const [index, start] of starts.entries()) {
		const workId = start[1];
		if (workId === undefined || listings.has(workId)) continue;
		// 次の作品の始まりまでが、この作品の HTML
		const item = parseListingItem(html.slice(start.index, starts[index + 1]?.index));
		if (item) listings.set(workId, item);
	}

	return listings;
}

/** 検索結果と保存値を比べた結果（作品 ID の集合） */
export interface ListingComparison {
	/** 価格も割引率も、保存値と同じ */
	unchangedIds: string[];
	/** 価格か割引率が、保存値と違う（個別に取り直す候補） */
	changedIds: string[];
	/** 検索結果から価格が読めなかった（HTML の形が変わった・その作品だけ形が違う） */
	unreadableIds: string[];
	/** works にまだ無い（新作） */
	newIds: string[];
}

/**
 * 検索結果の価格・割引率を、works の保存値と比べる
 *
 * 比べるのは `price.current` と `price.discount`。どちらも個別取得の値をそのまま保存したもので
 * （`work-mapper.ts` の `toPrice`）、検索結果の値と一致する（2026-11-28・44 作品で確認）。
 *
 * @param workIds 今回の収集で見つかった作品 ID
 * @param listings `parseSearchListing` の結果をページぶん合わせたもの
 * @param existingWorksMap works の保存値
 */
export function compareListingWithStored(
	workIds: readonly string[],
	listings: ReadonlyMap<string, SearchListingItem>,
	existingWorksMap: ReadonlyMap<string, WorkDocument>,
): ListingComparison {
	const result: ListingComparison = {
		unchangedIds: [],
		changedIds: [],
		unreadableIds: [],
		newIds: [],
	};

	for (const workId of workIds) {
		const stored = existingWorksMap.get(workId);
		const listing = listings.get(workId);
		if (!stored) {
			result.newIds.push(workId);
		} else if (!listing) {
			result.unreadableIds.push(workId);
		} else if (
			listing.price !== stored.price?.current ||
			(listing.discountRate ?? 0) !== (stored.price?.discount ?? 0)
		) {
			result.changedIds.push(workId);
		} else {
			result.unchangedIds.push(workId);
		}
	}

	return result;
}
