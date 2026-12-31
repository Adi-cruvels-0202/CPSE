import { createFileRoute } from "@tanstack/react-router";
import PayoutsPage from "@/merchant/features/tools/PayoutsPage";
import { merchantHead } from "@/merchant/head";

export const Route = createFileRoute("/merchant/_shell/payouts")({
  head: () => merchantHead("Payouts", "Money from online orders, sent to your account."),
  component: PayoutsPage,
});
