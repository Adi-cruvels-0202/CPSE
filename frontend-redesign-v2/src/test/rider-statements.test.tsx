import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminApi, type RiderStatementDetail } from "@/admin/adminApi";
import { RiderStatements } from "@/admin/RiderStatements";
import { WeeklyPay } from "@/rider/RiderApp";
import { riderApi } from "@/rider/riderApi";

vi.mock("@/merchant/hooks/useToast", () => ({ useToast: () => ({ showToast: vi.fn() }) }));

const show = (ui: ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

const week = { start: "2026-11-02", endsOn: "2026-11-08", isOver: true };
const statement = {
  rider: { id: "r1", name: "Ravi", phone: "9800000001" },
  trips: 2,
  tripsPaise: 5000,
  bonusPaise: 0,
  otherPaise: 0,
  totalPaise: 5000,
  carriedPaise: 1000,
  duePaise: 6000,
};
const detail: RiderStatementDetail = {
  week,
  statement,
  laterCorrectionsPaise: 0,
  lines: [],
  payouts: [],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Weekly rider pay", () => {
  it("records exactly the amount the admin was shown", async () => {
    vi.spyOn(adminApi, "riderStatements").mockResolvedValue({
      data: {
        week,
        statements: [statement],
        totals: { totalPaise: 5000, duePaise: 6000 },
        ready: true,
      },
    } as never);
    vi.spyOn(adminApi, "riderStatement").mockResolvedValue(detail);
    const pay = vi.spyOn(adminApi, "payRiderStatement").mockResolvedValue({
      ...detail,
      statement: { ...statement, duePaise: 0 },
    });
    show(<RiderStatements />);
    fireEvent.click(await screen.findByRole("button", { name: /Open Ravi/ }));
    fireEvent.change(await screen.findByLabelText(/Payment reference/), {
      target: { value: " UPI-77 " },
    });
    fireEvent.click(screen.getByRole("button", { name: /Mark .* paid/ }));
    await waitFor(() =>
      expect(pay).toHaveBeenCalledWith("r1", {
        week: "2026-11-02",
        amountPaise: 6000,
        reference: "UPI-77",
      }),
    );
    await waitFor(() => expect(screen.queryByLabelText(/Payment reference/)).toBeNull());
  });

  it("warns about corrections made after the week, and clears the reference when the amount changed", async () => {
    vi.spyOn(adminApi, "riderStatements").mockResolvedValue({
      data: {
        week,
        statements: [statement],
        totals: { totalPaise: 5000, duePaise: 6000 },
        ready: true,
      },
    } as never);
    vi.spyOn(adminApi, "riderStatement").mockResolvedValue({
      ...detail,
      laterCorrectionsPaise: -2000,
    });
    vi.spyOn(adminApi, "payRiderStatement").mockRejectedValue(new Error("changed"));
    show(<RiderStatements />);
    fireEvent.click(await screen.findByRole("button", { name: /Open Ravi/ }));
    expect(await screen.findByText(/made after this week/)).toBeInTheDocument();
    const box = screen.getByLabelText(/Payment reference/);
    fireEvent.change(box, { target: { value: "UPI-77" } });
    fireEvent.click(screen.getByRole("button", { name: /Mark .* paid/ }));
    await waitFor(() => expect(box).toHaveValue(""));
  });

  it("does not offer to pay a week that is still running", async () => {
    const running = { ...week, isOver: false };
    vi.spyOn(adminApi, "riderStatements").mockResolvedValue({
      data: {
        week: running,
        statements: [statement],
        totals: { totalPaise: 5000, duePaise: 6000 },
        ready: true,
      },
    } as never);
    vi.spyOn(adminApi, "riderStatement").mockResolvedValue({ ...detail, week: running });
    show(<RiderStatements />);
    fireEvent.click(await screen.findByRole("button", { name: /Open Ravi/ }));
    expect(await screen.findByText("To pay now")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Payment reference/)).toBeNull();
    expect(screen.getByRole("button", { name: "Later week" })).toBeDisabled();
  });

  it("shows a rider which weeks are paid", async () => {
    vi.spyOn(riderApi, "statements").mockResolvedValue({
      ready: true,
      weeks: [
        { ...week, trips: 2, totalPaise: 5000, unpaidPaise: 5000 },
        {
          ...week,
          start: "2026-10-26",
          endsOn: "2026-11-01",
          trips: 1,
          totalPaise: 900,
          unpaidPaise: 0,
        },
      ],
    });
    show(<WeeklyPay />);
    expect(await screen.findByText(/to be paid/)).toBeInTheDocument();
    expect(screen.getByText(/1 trip · paid/)).toBeInTheDocument();
  });
});
