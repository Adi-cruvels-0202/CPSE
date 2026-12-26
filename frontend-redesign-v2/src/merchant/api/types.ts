/**
 * The shapes the merchant API answers with — backend docs/API.md, Merchant
 * sections. Money is always integer paise.
 */

export interface Merchant {
  id: string;
  email: string;
  fullName: string | null;
  phone: string | null;
  createdAt: string;
}

export interface StoreSummary {
  id: string;
  name: string;
  slug: string;
  isPublished: boolean;
  logoUrl: string | null;
}

export type Day = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export interface OpeningWindow {
  open: string;
  close: string;
}
export type OpeningHours = Partial<Record<Day, OpeningWindow[]>>;

export interface StoreAddress {
  line1: string;
  line2: string | null;
  city: string;
  state: string | null;
  postalCode: string | null;
  country: string;
}

export interface Store {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  shopCategory: string | null;
  phone: string | null;
  email: string | null;
  address: StoreAddress | null;
  latitude: number | null;
  longitude: number | null;
  logoUrl: string | null;
  coverImageUrl: string | null;
  timezone: string;
  openingHours: OpeningHours;
  hours: { isOpen: boolean; opensAt: string | null };
  fulfilment: {
    pickupEnabled: boolean;
    deliveryEnabled: boolean;
    deliveryFeePaise: number;
    minOrderPaise: number;
    freeDeliveryThresholdPaise: number | null;
    deliveryRadiusKm: number | null;
  };
  paymentMethods: { cash: boolean; online: boolean };
  isPublished: boolean;
  verificationStatus?: 'not_submitted' | 'pending' | 'verified' | 'rejected';
  /** Set when the owner pressed Publish before verification: approval publishes the store. */
  publishRequestedAt?: string | null;
  khata?: { enabled: boolean; dueDays: number; autoReminders: boolean };
  publicPath: string;
  createdAt: string;
  updatedAt: string;
}

export interface Holiday {
  id: string;
  date: string;
  reason: string | null;
}

export interface Category {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  isActive: boolean;
  sortOrder: number;
  /** Customers cannot pay for this category's products with CPSE coins (migration 0058). */
  coinsExcluded: boolean;
  productCount: number;
}

export interface Variant {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  weightGrams: number | null;
  pricePaise: number;
  mrpPaise: number | null;
  costPaise: number | null;
  isActive: boolean;
  sortOrder: number;
  quantityOnHand: number | null;
  reservedQuantity: number | null;
  availableQuantity: number | null;
  isLowStock: boolean;
}

export interface ProductImage {
  id: string;
  url: string;
  altText: string | null;
  sortOrder: number;
}

export interface Product {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  categoryId: string | null;
  categoryName: string | null;
  unit: string;
  taxPercent: number;
  trackInventory: boolean;
  lowStockThreshold: number | null;
  isActive: boolean;
  /** Customers cannot pay for it with CPSE coins (migration 0058). */
  coinsExcluded: boolean;
  pricePaise: number;
  images: ProductImage[];
  variants: Variant[];
  stock: { quantityOnHand: number; reservedQuantity: number; availableQuantity: number } | null;
  isLowStock: boolean;
}

export interface StockVariant {
  id: string;
  productId: string;
  productName: string;
  name: string;
  sku: string | null;
  quantityOnHand: number;
  reservedQuantity: number;
  availableQuantity: number;
  isLowStock: boolean;
}

export interface LedgerEntry {
  id: string;
  movementType: string;
  productId: string;
  productName: string | null;
  variantId: string;
  variantName: string | null;
  sku: string | null;
  onHandChange: number;
  reservedChange: number;
  onHandAfter: number;
  reservedAfter: number;
  availableAfter: number;
  unitCostPaise: number | null;
  reason: string | null;
  notes: string | null;
  reference: { type: string; id: string; number: string | null } | null;
  performedBy: { type: string; id: string | null };
  createdAt: string;
}

export interface Totals {
  subtotalPaise: number;
  discountPaise: number;
  deliveryFeePaise?: number;
  taxPaise: number;
  totalPaise: number;
}

export interface LineItem {
  id: string;
  productId: string | null;
  variantId: string | null;
  productName: string;
  variantName: string | null;
  sku: string | null;
  quantity: number;
  unitPricePaise: number;
  lineSubtotalPaise: number;
  taxPercent: number;
  taxPaise: number;
  lineTotalPaise: number;
  /** Set when the shop could not pack all of it: what was ordered, and how many are missing. */
  orderedQuantity?: number;
  unavailableQuantity?: number;
}

export type OrderStatus =
  | 'pending_payment' | 'placed' | 'accepted' | 'preparing'
  | 'ready_for_pickup' | 'out_for_delivery' | 'completed' | 'cancelled' | 'rejected';

export interface Order {
  id: string;
  /** CPSE coins the customer used on this order (migration 0052); null when none. */
  coins?: { used: number; discountPaise: number; returned?: number; returnedDiscountPaise?: number } | null;
  orderNumber: string;
  status: OrderStatus;
  statusLabel: string;
  paymentStatus: string;
  paymentMethod: 'cash' | 'online' | 'khata';
  fulfilmentMode: 'pickup' | 'delivery';
  allowedActions: string[];
  customer: { id: string; name: string | null; phone: string | null };
  customerNote: string | null;
  cancellationReason: string | null;
  totals: Totals;
  itemCount: number;
  placedAt: string;
  acceptedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  deliveryAddress?: Record<string, string | null> | null;
  items?: LineItem[];
  /** Lines the shop had none of; the order went ahead without them. */
  unavailableItems?: LineItem[];
  itemsChangedAt?: string | null;
  /** Items can be marked not available until the order is ready. */
  canChangeItems?: boolean;
  history?: { status: OrderStatus; changedBy: string; note: string | null; at: string }[];
}

export type PaidBy = 'cash' | 'upi' | 'card' | 'other';

export interface Sale {
  id: string;
  invoiceNumber: string;
  paymentMethod: PaidBy;
  /** What was received and what is still owed on the bill. */
  payment: { status: 'paid' | 'part_paid' | 'unpaid'; paidPaise: number; balancePaise: number };
  payments?: { id: string; amountPaise: number; paymentMethod: PaidBy; /** Set on a row that undoes that payment (its amount is negative). */ reversesId?: string | null; at: string }[];
  customerName: string | null;
  customerPhone: string | null;
  notes: string | null;
  totals: Totals;
  itemCount: number;
  items?: LineItem[];
  createdAt: string;
}

export interface Dashboard {
  date: string;
  today: { ordersCount: number; ordersRevenuePaise: number; salesCount: number; salesRevenuePaise: number };
  openOrders: { placed: number; accepted: number; preparing: number; ready: number };
  lowStock: {
    productId: string;
    productName: string;
    variantId: string;
    variantName: string;
    sku: string | null;
    availableQuantity: number;
    lowStockThreshold: number;
  }[];
  recentOrders: {
    id: string;
    orderNumber: string;
    status: OrderStatus;
    statusLabel: string;
    fulfilmentMode: string;
    totalPaise: number;
    placedAt: string;
  }[];
}

// ── Google Maps (migration 0057) ─────────────────────────────────────────────

export type GoogleStatus = 'not_started' | 'in_progress' | 'pending_verification' | 'verified' | 'disconnected';
export type GooglePath = 'new_listing' | 'existing_listing';

export interface GoogleConnection {
  available: boolean;
  status: GoogleStatus;
  path: GooglePath | null;
  mapsUrl: string | null;
  storefrontLinked: boolean;
  storefrontLinkOutdated: boolean;
  statusChangedAt: string | null;
  updatedAt: string | null;
  storefrontUrl: string;
  isPublished: boolean;
  profileGaps: ('address' | 'location' | 'phone' | 'hours')[];
  prefill: {
    name: string;
    category: string | null;
    phone: string | null;
    website: string;
    address: { line1: string | null; line2: string | null; city: string | null; state: string | null; postalCode: string | null; country: string };
    latitude: number | null;
    longitude: number | null;
  };
}

export interface GoogleUpdate {
  path?: GooglePath | null;
  status?: GoogleStatus;
  mapsUrl?: string | null;
  storefrontLinked?: boolean;
}
