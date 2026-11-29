import table from "../../content/ingredient-nutrition.json";
import type { Offer } from "@/shared/grocery";
import { searchKey } from "@/shared/search";
import { normalizeUnit } from "@/shared/units";
import { gramsPerUnit, isMealKit, type IngredientInfo } from "@/shared/weights";
import type { Context } from "./trpc";
import type { ContentStore, StoreRecipe } from "./content-store";
import { priceMemo } from "./prices";

type DB = Context["db"];
const weights = table as Record<string, IngredientInfo>;

export type RecipeCost = { perServe: number; priced: number; of: number };

/**
 * Grams per ml for an ingredient from the table (its grams per tablespoon, teaspoon or cup;
 * the table uses Australian 20 ml tablespoons). Null when the table doesn't know it.
 */
export function densityFromTable(name: string): number | null {
  const g = weights[name.toLowerCase().trim()]?.g;
  if (!g) return null;
  const density = g.ml ?? (g.tbsp != null ? g.tbsp / 20 : g.tsp != null ? g.tsp / 5 : g.cup != null ? g.cup / 250 : null);
  return density != null && density > 0 && density < 3 ? Math.round(density * 1000) / 1000 : null;
}

/**
 * What one ingredient line costs, pro rata (what you use, not the whole pack):
 * grams × price per kg, or count × price each. Null when it can't be worked out.
 */
function lineCost(recipe: StoreRecipe, i: StoreRecipe["ingredients"][number], offer: Offer): number | null {
  if (offer.unitPrice == null || !offer.unitBasis) return null;
  const unit = normalizeUnit(i.unit) ?? "count";
  const qty = i.qty ?? 1;
  if (offer.unitBasis === "each") return unit === "count" ? qty * offer.unitPrice : null;
  const info = weights[i.name.toLowerCase().trim()];
  const per = info ? gramsPerUnit(info, unit, isMealKit(recipe.slug)) : unit === "g" || unit === "ml" ? 1 : unit === "kg" || unit === "l" ? 1000 : undefined;
  if (per == null) return null;
  return ((qty * per) / 1000) * offer.unitPrice;
}

/** Cost per serve of a meal from cached prices; pantry staples and optional extras are left out. */
export function recipeCost(recipe: StoreRecipe, offers: Map<string, Offer>): RecipeCost | null {
  const lines = recipe.ingredients.filter((i) => !i.pantry && !i.optional && !i.blendSlug);
  if (lines.length === 0) return null;
  let total = 0;
  let priced = 0;
  for (const i of lines) {
    const offer = offers.get(searchKey(i.name));
    const cost = offer ? lineCost(recipe, i, offer) : null;
    if (cost != null && Number.isFinite(cost)) {
      total += cost;
      priced++;
    }
  }
  // Only claim a cost when most of the shopping is priced; scale up for the rest.
  if (priced < Math.max(2, lines.length * 0.6)) return null;
  const estimate = (total / priced) * lines.length;
  return { perServe: Math.round((estimate / recipe.servings) * 100) / 100, priced, of: lines.length };
}

/** Costs for every meal, per household database, and the price version they were worked out from. */
const costCache = new WeakMap<DB, { version: number; costs: Map<string, RecipeCost | null> }>();

/**
 * Costs for every meal, cached until a price changes. Works from the in-memory price cache,
 * so it reads no rows once that's loaded. Call it once per request, not once per recipe.
 */
export function allRecipeCosts(db: DB, store: ContentStore): Map<string, RecipeCost | null> {
  const prices = priceMemo(db);
  const cached = costCache.get(db);
  if (cached?.version === prices.version) return cached.costs;
  const costs = new Map(store.recipes.filter((r) => r.kind === "meal").map((r) => [r.slug, recipeCost(r, prices.cheapest)]));
  costCache.set(db, { version: prices.version, costs });
  return costs;
}

/** Ingredient names worth pricing (for the background refresh), most used first. */
export function ingredientsToPrice(store: ContentStore): string[] {
  const counts = new Map<string, number>();
  for (const r of store.recipes) {
    if (r.kind !== "meal") continue;
    for (const i of r.ingredients) if (!i.pantry && !i.optional && !i.blendSlug) counts.set(i.name, (counts.get(i.name) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}
