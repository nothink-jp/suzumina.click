import type { WorkDocument } from "@suzumina.click/shared-types";
import { describe, expect, it } from "vitest";
import { compareListingWithStored, parseSearchListing } from "../search-listing";

/** 実際の検索結果（2026-11-28 取得）の 1 件ぶんから、価格まわりの形だけを残したもの */
function listingItem(params: {
	workId: string;
	price?: string;
	originalPrice?: string;
	discountRate?: number;
}): string {
	const priceParts = (value: string) => `
		<span class="work_price_parts">
			<span class="work_price_prefix"></span>
			<span class="work_price_base">${value}</span>
			<span class="work_price_suffix">円</span>
		</span>
		<div data-vue-component="currency-price" data-currency_price='{"JPY":110,"USD":0.69}'></div>`;
	return `
		<li
  data-list_item_product_id="${params.workId}"      data-rec-impression="true"
  class="search_result_img_box_inner type_exclusive_01 "
>
<dl class="work_img_main"><dd class="work_name"><a href="https://www.dlsite.com/maniax/work/=/product_id/${params.workId}.html">作品</a></dd>
<dd class="work_price_wrap">
${params.price === undefined ? "" : `<span class="work_price  ">${priceParts(params.price)}</span>`}
${params.originalPrice === undefined ? "" : `<span class="strike  ">${priceParts(params.originalPrice)}</span>`}
</dd>
<dd class="work_dl">販売数:&nbsp;<span class="_dl_count_${params.workId}">538</span></dd>
${params.discountRate === undefined ? "" : `<span class="icon_lead_01 type_sale">${params.discountRate}%OFF</span>`}
</dl>
</li>`;
}

function storedWork(price: { current: number; discount?: number }): WorkDocument {
	return { price: { ...price, currency: "JPY" } } as WorkDocument;
}

describe("parseSearchListing", () => {
	it("割引の無い作品は、現在の価格だけを読む", () => {
		const html = listingItem({ workId: "RJ01654877", price: "1,650" });

		expect(parseSearchListing(html)).toEqual(
			new Map([["RJ01654877", { price: 1650, originalPrice: undefined, discountRate: undefined }]]),
		);
	});

	it("セール中の作品は、現在の価格・割引前の価格・割引率を読む", () => {
		const html = listingItem({
			workId: "RJ236867",
			price: "110",
			originalPrice: "220",
			discountRate: 50,
		});

		expect(parseSearchListing(html).get("RJ236867")).toEqual({
			price: 110,
			originalPrice: 220,
			discountRate: 50,
		});
	});

	it("作品ごとに区切って読む（隣の作品の割引率を拾わない）", () => {
		const html =
			listingItem({ workId: "RJ000001", price: "1,100" }) +
			listingItem({ workId: "RJ000002", price: "550", originalPrice: "1,100", discountRate: 50 });

		const listings = parseSearchListing(html);

		expect(listings.get("RJ000001")).toEqual({
			price: 1100,
			originalPrice: undefined,
			discountRate: undefined,
		});
		expect(listings.get("RJ000002")?.discountRate).toBe(50);
	});

	it("無料（0 円）の作品も読む", () => {
		expect(
			parseSearchListing(listingItem({ workId: "RJ000003", price: "0" })).get("RJ000003"),
		).toEqual({ price: 0, originalPrice: undefined, discountRate: undefined });
	});

	it("価格が読めない作品は、結果に入れない（値を推測しない）", () => {
		const html =
			listingItem({ workId: "RJ000004" }) + listingItem({ workId: "RJ000005", price: "880" });

		const listings = parseSearchListing(html);

		expect(listings.has("RJ000004")).toBe(false);
		expect(listings.get("RJ000005")?.price).toBe(880);
	});

	it("現在の価格が読めないときに、割引前の価格（strike）を現在の価格として読まない", () => {
		const html = listingItem({ workId: "RJ000006", originalPrice: "220" }).replace(
			'<span class="strike',
			'<span class="work_price  "><span class="work_price_parts"></span></span>\n<span class="strike',
		);

		expect(parseSearchListing(html).has("RJ000006")).toBe(false);
	});

	it("作品の区切りが無い HTML では、何も読まない", () => {
		expect(parseSearchListing('<div id="search_result_list"></div>').size).toBe(0);
	});
});

describe("compareListingWithStored", () => {
	it("価格も割引率も同じなら unchanged", () => {
		const result = compareListingWithStored(
			["RJ000001", "RJ000002"],
			new Map([
				["RJ000001", { price: 1100 }],
				["RJ000002", { price: 550, originalPrice: 1100, discountRate: 50 }],
			]),
			new Map([
				["RJ000001", storedWork({ current: 1100 })],
				["RJ000002", storedWork({ current: 550, discount: 50 })],
			]),
		);

		expect(result).toEqual({
			unchangedIds: ["RJ000001", "RJ000002"],
			changedIds: [],
			unreadableIds: [],
			newIds: [],
		});
	});

	it("セールの開始・終了・価格の変更は changed", () => {
		const result = compareListingWithStored(
			["RJ_START", "RJ_END", "RJ_PRICE", "RJ_RATE"],
			new Map([
				["RJ_START", { price: 550, originalPrice: 1100, discountRate: 50 }],
				["RJ_END", { price: 1100 }],
				["RJ_PRICE", { price: 1320 }],
				["RJ_RATE", { price: 770, originalPrice: 1100, discountRate: 30 }],
			]),
			new Map([
				["RJ_START", storedWork({ current: 1100 })],
				["RJ_END", storedWork({ current: 550, discount: 50 })],
				["RJ_PRICE", storedWork({ current: 1100 })],
				["RJ_RATE", storedWork({ current: 770, discount: 50 })],
			]),
		);

		expect(result.changedIds).toEqual(["RJ_START", "RJ_END", "RJ_PRICE", "RJ_RATE"]);
		expect(result.unchangedIds).toEqual([]);
	});

	it("works に無い作品は new、価格が読めなかった作品は unreadable", () => {
		const result = compareListingWithStored(
			["RJ_NEW", "RJ_UNREADABLE"],
			new Map([["RJ_NEW", { price: 1100 }]]),
			new Map([["RJ_UNREADABLE", storedWork({ current: 1100 })]]),
		);

		expect(result.newIds).toEqual(["RJ_NEW"]);
		expect(result.unreadableIds).toEqual(["RJ_UNREADABLE"]);
	});
});
