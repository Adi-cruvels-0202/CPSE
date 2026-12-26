import { Banknote, CreditCard, Mail, NotebookPen, Phone } from "lucide-react";
import type { ReactNode } from "react";

/**
 * How a shop takes payment and how to reach it, on the shop page itself (spec
 * §2.2). Both come from the shop's own settings; nothing is promised that the
 * shop has not switched on.
 */

type PayAndHelpStore = {
  payment?: { cashOnDelivery?: boolean; online?: boolean; khata?: boolean };
  fulfilment?: { pickupEnabled?: boolean; deliveryEnabled?: boolean };
  contact?: { phone?: string | null; email?: string | null };
};

function cashLabel({ pickupEnabled, deliveryEnabled }: NonNullable<PayAndHelpStore["fulfilment"]>) {
  if (pickupEnabled && deliveryEnabled) return "Cash on pickup or delivery";
  return deliveryEnabled ? "Cash on delivery" : "Cash on pickup";
}

export function PayAndHelp({ store }: { store: PayAndHelpStore }) {
  const { payment = {}, fulfilment = {}, contact = {} } = store;
  const ways: { label: string; icon: ReactNode }[] = [];
  if (payment.cashOnDelivery) ways.push({ label: cashLabel(fulfilment), icon: <Banknote /> });
  if (payment.online) ways.push({ label: "Pay online", icon: <CreditCard /> });
  if (payment.khata) ways.push({ label: "Khata, if you have one here", icon: <NotebookPen /> });
  const link =
    "inline-flex min-h-11 max-w-full items-center gap-2 rounded-xl border bg-paper px-3 text-sm font-semibold hover:border-border-strong [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0";

  return (
    <div className="surface grid gap-4 p-4 sm:grid-cols-2">
      <section aria-labelledby="pay-title" className="min-w-0">
        <h2 id="pay-title" className="mb-2 text-sm font-bold">
          Ways to pay
        </h2>
        {ways.length ? (
          <ul className="space-y-1.5 text-sm">
            {ways.map((way) => (
              <li
                key={way.label}
                className="flex items-center gap-2 [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0 [&_svg]:text-primary-strong"
              >
                <span aria-hidden="true">{way.icon}</span>
                {way.label}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">The shop hasn’t set this up yet.</p>
        )}
      </section>
      <section aria-labelledby="help-title" className="min-w-0">
        <h2 id="help-title" className="mb-2 text-sm font-bold">
          Need help? Ask the shop
        </h2>
        {contact.phone || contact.email ? (
          <div className="flex flex-wrap gap-2">
            {contact.phone ? (
              <a href={`tel:${contact.phone}`} className={link}>
                <Phone aria-hidden="true" />
                <span className="numeric">
                  <span className="sr-only">Call </span>
                  {contact.phone}
                </span>
              </a>
            ) : null}
            {contact.email ? (
              <a href={`mailto:${contact.email}`} className={link}>
                <Mail aria-hidden="true" />
                <span className="min-w-0 truncate">
                  <span className="sr-only">Email </span>
                  {contact.email}
                </span>
              </a>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            The shop hasn’t added a phone number or email.
          </p>
        )}
      </section>
    </div>
  );
}
