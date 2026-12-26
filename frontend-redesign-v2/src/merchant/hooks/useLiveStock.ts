import { useCallback, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { stockApi, type StockLevel } from "../api/endpoints";
import type { Product } from "../api/types";

/** The product with its stock as it is now; the same object when nothing changed. */
export function withStock(product: Product, levels: Map<string, StockLevel>): Product {
  if (!product.trackInventory) return product;
  const same = product.variants.every((v) => {
    const now = levels.get(v.id);
    return (
      !now ||
      (now.quantityOnHand === v.quantityOnHand && now.reservedQuantity === v.reservedQuantity)
    );
  });
  if (same) return product;
  const isLow = (available: number) =>
    product.lowStockThreshold != null && available <= product.lowStockThreshold;
  const variants = product.variants.map((v) => {
    const now = levels.get(v.id);
    if (!now) return v;
    const availableQuantity = now.quantityOnHand - now.reservedQuantity;
    return {
      ...v,
      quantityOnHand: now.quantityOnHand,
      reservedQuantity: now.reservedQuantity,
      availableQuantity,
      isLowStock: isLow(availableQuantity),
    };
  });
  // Product totals count the sizes on sale only, as the server's do.
  const active = variants.filter((v) => v.isActive);
  const sum = (key: "quantityOnHand" | "reservedQuantity" | "availableQuantity") =>
    active.reduce((total, v) => total + (v[key] ?? 0), 0);
  return {
    ...product,
    variants,
    isLowStock: active.some((v) => v.isLowStock),
    stock: product.stock && {
      quantityOnHand: sum("quantityOnHand"),
      reservedQuantity: sum("reservedQuantity"),
      availableQuantity: sum("availableQuantity"),
    },
  };
}

type Cached = Product[] | { data: { products: Product[] } } | undefined;

/**
 * Keeps the stock on every merchant screen live. One small request every ten
 * seconds, and its numbers are written into the product lists already loaded,
 * so a counter sale, an online order or a delivery received on any phone shows
 * on the till, Products and Stock without loading the catalogue again.
 */
export function useLiveStock(storeId: string | null | undefined) {
  const queryClient = useQueryClient();
  const { data, dataUpdatedAt, refetch } = useQuery({
    queryKey: ["stock-levels", storeId],
    queryFn: () => stockApi.levels(storeId!),
    enabled: !!storeId,
    staleTime: 5_000,
    refetchInterval: 10_000,
    refetchOnWindowFocus: true,
  });

  useEffect(() => {
    if (!data) return;
    const levels = new Map(data.levels.map((level) => [level.variantId, level]));
    const update = (cached: Cached): Cached => {
      if (Array.isArray(cached)) return cached.map((p) => withStock(p, levels));
      if (!cached?.data?.products) return cached;
      return {
        ...cached,
        data: { ...cached.data, products: cached.data.products.map((p) => withStock(p, levels)) },
      };
    };
    for (const name of ["products", "products-all"])
      queryClient.setQueriesData<Cached>({ queryKey: [name, storeId] }, update);
    // Every answer is applied, even an unchanged one: a product list that was
    // already on its way may have put older numbers back.
  }, [data, dataUpdatedAt, queryClient, storeId]);

  return useCallback(() => refetch(), [refetch]);
}
