/**
 * For customer screens that show whether an item is left. (Merchant screens use
 * useLiveStock.) Gentle on purpose: the API limit is per connection.
 */
export const liveStock = {
  refetchInterval: 60_000,
  refetchOnWindowFocus: true,
} as const;
