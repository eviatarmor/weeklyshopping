import { eq } from "drizzle-orm";
import { isVegetarianProduct, pickBestBuy, type Offer, type PriceComparison, type Store } from "@/shared/grocery";
import { extraWords, matches } from "@/shared/product-match";
import { searchKey } from "@/shared/search";
import type { Context } from "./trpc";
import { priceCache, productVegetarian } from "./db/schema";
import { GROCERS } from "./grocers";

type DB = Context["db"];

/** Prices change weekly (specials start on Wednesdays); a day-old comparison is fine. */
const MAX_AGE_MS = 24 * 60 * 60_000;
/** How long to keep a comparison where one store couldn't be reached. */
const PARTIAL_AGE_MS = 20 * 60_000;
/** Ingredient look-ups per store per comparison (each one is a request to the store). */
const MAX_INGREDIENT_CHECKS = 3;
const STORES: Store[] = ["woolworths", "coles"];
async function vegetarian(db: DB, offer: Offer, budget: { left: number }): Promise<boolean | null> {
  const key = `${offer.store}:${offer.productId}`;
  const known = db.select().from(productVegetarian).where(eq(productVegetarian.key, key)).get();
  if (known) return known.vegetarian;
  if (!isVegetarianProduct(offer.name, null)) return remember(db, key, false);
  if (budget.left <= 0) return null; // not checked yet: try again next time
  budget.left--;
  try {
    return remember(db, key, isVegetarianProduct(offer.name, await GROCERS[offer.store].ingredients(offer.productId)));
  } catch {
    return null;
  }
}

function remember(db: DB, key: string, value: boolean): boolean {
  db.insert(productVegetarian).values({ key, vegetarian: value, checkedAt: Date.now() }).onConflictDoUpdate({ target: productVegetarian.key, set: { vegetarian: value, checkedAt: Date.now() } }).run();
  return value;
}

/** The vegetarian matches for an item at one store, in the store's relevance order. */
/** The vegetarian matches for an item at one store; `ok` is false when the store couldn't be reached. */
async function storeMatches(db: DB, store: Store, item: string): Promise<{ offers: Offer[]; ok: boolean }> {
  let results: Offer[];
  try {
    results = await GROCERS[store].search(item);
  } catch (error) {
    console.error(`price search failed (${store})`, error);
    return { offers: [], ok: false };
  }
  // Keep the closest names: "Onion Brown each" over "Brown Onion & Garlic Mix".
  const matching = results.filter((o) => matches(item, o.name));
  const closest = Math.min(...matching.map((o) => extraWords(item, o.name)));
  const relevant = matching.filter((o) => extraWords(item, o.name) <= closest + 1).slice(0, 6);
  const budget = { left: MAX_INGREDIENT_CHECKS };
  const kept: Offer[] = [];
  let unchecked = false;
  for (const offer of relevant) {
    const verdict = await vegetarian(db, offer, budget);
    if (verdict === true) kept.push(offer);
    else if (verdict === null) unchecked = true;
  }
  // Nothing confirmed yet but some couldn't be checked: treat like a hiccup so it's retried soon.
  return { offers: kept, ok: kept.length > 0 || !unchecked };
}

async function compare(db: DB, item: string): Promise<{ data: PriceComparison; complete: boolean }> {
  const results = await Promise.all(STORES.map((s) => storeMatches(db, s, item)));
  const perStore = results.map((r) => r.offers);
  const all = perStore.flat();
  const byPrice = (a: Offer, b: Offer) => a.price - b.price;
  // Compare unit prices on the basis most products use (per kg, per litre or each).
  const bases = new Map<string, number>();
  for (const o of all) if (o.unitBasis) bases.set(o.unitBasis, (bases.get(o.unitBasis) ?? 0) + 1);
  const basis = [...bases].sort((a, b) => b[1] - a[1])[0]?.[0];
  const withUnit = all.filter((o) => o.unitBasis === basis && o.unitPrice != null);
  const picks = perStore.flatMap((list) => pickBestBuy(list) ?? []);
  return {
    data: {
      // The best buy at each store, then the better of those two.
      cheapest: pickBestBuy(picks),
      bestValue: withUnit.sort((a, b) => a.unitPrice! - b.unitPrice! || byPrice(a, b))[0] ?? null,
      offers: picks,
      fetchedAt: Date.now(),
    },
    complete: results.every((r) => r.ok),
  };
}

/** priceCache key prefix. Versioned so results from earlier versions (IGA, or Coles hiccups) aren't reused. */
const PRICE_VERSION = "v4:";

/**
 * An in-memory copy of one household's price cache. It's read from SQLite once when the
 * Durable Object starts, then kept up to date by every write below. Recipe costs and the
 * background refresh use it instead of scanning the table, because every scanned row
 * counts towards the free plan's daily rows-read limit.
 */
export type PriceMemo = {
  /** When each ingredient (by search key) was last priced. */
  fetchedAt: Map<string, number>;
  /** The best buy for each ingredient (by search key) that has one. */
  cheapest: Map<string, Offer>;
  /** Goes up on every write, so anything worked out from these prices knows to redo it. */
  version: number;
};
const memos = new WeakMap<DB, PriceMemo>();

function note(memo: PriceMemo, term: string, data: PriceComparison, fetchedAt: number) {
  if (!term.startsWith(PRICE_VERSION)) return;
  const key = term.slice(PRICE_VERSION.length);
  memo.fetchedAt.set(key, fetchedAt);
  if (data.cheapest) memo.cheapest.set(key, data.cheapest);
  else memo.cheapest.delete(key);
}

/** This database's price cache, loaded on first use (one full read per Durable Object start). */
export function priceMemo(db: DB): PriceMemo {
  let memo = memos.get(db);
  if (!memo) {
    memo = { fetchedAt: new Map(), cheapest: new Map(), version: 0 };
    for (const row of db.select().from(priceCache).all()) note(memo, row.term, row.data, row.fetchedAt);
    memos.set(db, memo);
  }
  return memo;
}

/** Save a comparison, and update the in-memory copy if it's loaded. */
function savePrice(db: DB, key: string, data: PriceComparison, fetchedAt: number) {
  const term = `${PRICE_VERSION}${key}`;
  db.insert(priceCache).values({ term, data, fetchedAt }).onConflictDoUpdate({ target: priceCache.term, set: { data, fetchedAt } }).run();
  const memo = memos.get(db);
  if (memo) {
    note(memo, term, data, fetchedAt);
    memo.version++;
  }
}

/** Cached comparison for a list item, refreshed when older than a day. */
export async function priceFor(db: DB, name: string): Promise<PriceComparison> {
  // One row by key: cheaper than loading the whole cache for a single look-up.
  const key = searchKey(name);
  const cached = db.select().from(priceCache).where(eq(priceCache.term, `${PRICE_VERSION}${key}`)).get();
  if (cached && Date.now() - cached.fetchedAt < MAX_AGE_MS) return cached.data;
  const { data, complete } = await compare(db, name);
  if (data.offers.length) {
    // Both stores answered: keep it for a day. One store had a hiccup: keep it for 20 minutes, then retry.
    const fetchedAt = complete ? data.fetchedAt : data.fetchedAt - MAX_AGE_MS + PARTIAL_AGE_MS;
    savePrice(db, key, data, fetchedAt);
  }
  return data;
}


/** Ingredient prices older than this are refreshed in the background (for recipe costs). */
const BACKGROUND_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * Price one ingredient that has no recent price (most used first), for recipe costs.
 * Returns false when everything is fresh. Called from the Durable Object alarm, a few a minute at most.
 */
export async function refreshOneIngredientPrice(db: DB, names: string[]): Promise<boolean> {
  const fetched = priceMemo(db).fetchedAt;
  const stale = names.find((name) => {
    const at = fetched.get(searchKey(name));
    return at == null || Date.now() - at > BACKGROUND_MAX_AGE_MS;
  });
  if (!stale) return false;
  const { data, complete } = await compare(db, stale);
  // Remember even "no match" so the same ingredient isn't retried every few minutes.
  const fetchedAt = complete || data.offers.length ? data.fetchedAt : data.fetchedAt - BACKGROUND_MAX_AGE_MS + PARTIAL_AGE_MS;
  savePrice(db, searchKey(stale), data, fetchedAt);
  return true;
}
