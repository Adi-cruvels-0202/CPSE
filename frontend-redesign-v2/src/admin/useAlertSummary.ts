import { useQuery } from "@tanstack/react-query";
import { adminApi } from "./adminApi";

/** Asked by the menu badge, the banner and this page; one query between them. */
export const useAlertSummary = (enabled: boolean) =>
  useQuery({
    queryKey: ["admin-alerts", "summary"],
    queryFn: () => adminApi.alertSummary(),
    enabled,
    refetchInterval: 60_000,
  });
