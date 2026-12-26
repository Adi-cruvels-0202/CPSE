import { vi } from 'vitest';

/**
 * A stand-in for src/lib/supabase.js.
 *
 * The auth calls are plain spies that each test stages, because what matters
 * there is how we translate Supabase's replies. `from(table)` instead runs
 * against small in-memory tables through a builder that mimics the parts of
 * PostgREST we actually use — eq/in/order/range/count, and maybeSingle/single.
 * A spy returning a fixed object would not catch a handler that filters on the
 * wrong column, which is exactly the bug that leaks another store's data.
 *
 * Used through `vi.mock`, which hoists above imports:
 *
 *   vi.mock('../src/lib/supabase.js', async () => {
 *     const { createSupabaseMock } = await import('./helpers/supabaseMock.js');
 *     return createSupabaseMock();
 *   });
 */

export const CUSTOMER_ID = '9f8a1c2e-5b3d-4a7f-9c1e-2d4b6a8c0e12';
/** A second customer, for tests where the usual test account is a shop. */
export const SHOPPER_ID = '9f8a1c2e-5b3d-4a7f-9c1e-2d4b6a8c0e34';
/** The shop account that advance() acts as, separate from any shopper. */
export const SHOP_OWNER_ID = '81111111-1111-4111-8111-0000000000a1';
export const STORE_ID = '11111111-1111-4111-8111-000000000001';
export const CATEGORY_ID = '21111111-1111-4111-8111-000000000001';

export const db = {
  /** id -> customers row. A Map because profile updates address rows by id. */
  customers: new Map(),
  /** table name -> rows */
  tables: new Map(),
  /** Supabase Storage stand-in: "bucket/path" → { body, contentType }. */
  storage: new Map(),
  /** Set to make the next storage upload fail. */
  failNextUpload: null,
  /** Set to force the next read to fail. */
  failNextQuery: null,
  /**
   * Set to `{ table, error }` to fail reads of one table only.
   *
   * `failNextQuery` hits whichever query runs first, which for a store-scoped
   * read is the store lookup — no use when the case under test is the second
   * query failing.
   */
  failQueryOnTable: null,
  /** Set to force the next update to fail. */
  failNextUpdate: null,
  /** Set to force the next insert to fail. */
  failNextInsert: null,
  /**
   * Set to make the next insert raise Postgres' unique-violation (23505),
   * which is how a duplicate Idempotency-Key surfaces in production.
   */
  uniqueViolationOnInsert: null,
};

const KNOWN_TABLES = [
  'customers',
  'stores',
  'categories',
  'products',
  'product_images',
  'product_variants',
  'saved_stores',
  'addresses',
  'carts',
  'cart_items',
  'orders',
  'order_items',
  'order_status_history',
  'payments',
  'payment_webhook_events',
  'notifications',
  'khata_accounts',
  'khata_transactions',
  'merchants',
  'inventory_ledger',
  'store_holidays',
  'sales',
  'sale_items',
  // Added after the mock's own fixtures were written; the integration suite
  // (helpers/pgSupabase.js) is what exercises them. Here they are simply empty.
  'refunds',
  'refund_events',
  'merchant_notifications',
  'notification_deliveries',
  'khata_reminders',
  'platform_admins',
  'store_verifications',
  'verification_documents',
  'verification_events',
  'suppliers',
  'purchases',
  'purchase_items',
  'inventory_batches',
  'customer_store_preferences',
  'favourite_products',
  'shopping_lists',
  'shopping_list_items',
  'customer_events',
  'store_customer_notes',
  'loyalty_programs',
  'loyalty_accounts',
  'loyalty_rewards',
  'loyalty_ledger',
  'coupons',
  'coupon_redemptions',
  'store_offers',
  'conversations',
  'messages',
  'store_announcements',
  'order_substitutions',
  'job_leases',
  'job_runs',
  'recurring_tasks',
  'customer_reminders',
  // The delivery network (migration 0054); exercised by the integration suite.
  'riders',
  'rider_documents',
  'rider_earnings',
  'rider_payouts',
  'store_delivery_preferences',
  'delivery_settings',
  'delivery_providers',
  'delivery_zones',
  'delivery_requests',
  'delivery_quotes',
  'delivery_assignments',
  'delivery_status_history',
  'delivery_webhook_events',
  // Old shop links (migration 0056); the integration suite covers the triggers.
  'store_slug_history',
  // Counter bill payments (migration 0069).
  'sale_payments',
];

/**
 * Column defaults the real tables fill in on insert, for the tables the API
 * inserts partial rows into. Without them a row created through the API
 * would come back with undefined where Postgres would have put a value.
 */
const COLUMN_DEFAULTS = {
  // migrations 0005, 0026
  categories: () => ({ description: null, sort_order: 0, is_active: true }),
  // migrations 0004, 0019, 0025
  stores: () => ({
    description: null,
    logo_url: null,
    cover_image_url: null,
    phone: null,
    email: null,
    address_line1: null,
    address_line2: null,
    city: null,
    state: null,
    postal_code: null,
    country: 'IN',
    latitude: null,
    longitude: null,
    opening_hours: {},
    timezone: 'Asia/Kolkata',
    pickup_enabled: true,
    delivery_enabled: false,
    min_order_paise: 0,
    delivery_fee_paise: 0,
    free_delivery_threshold_paise: null,
    delivery_radius_km: null,
    is_active: true,
    owner_id: null,
    is_published: false,
    shop_category: null,
    accepts_cash: true,
    accepts_online: false,
    khata_enabled: false,
    khata_due_days: 30,
    // The database default is 'not_submitted' (migration 0039). These mock
    // tests predate verification and exercise publishing itself; the KYC gate
    // in front of it is tested against real Postgres in tests/integration.
    verification_status: 'verified',
  }),
};

/** A row as the wire would deliver it: a snapshot, not a live reference. */
const copy = (row) => (row === null || row === undefined ? row : structuredClone(row));

function rowsOf(table) {
  if (table === 'customers') return [...db.customers.values()];
  return db.tables.get(table) ?? [];
}

export function resetDb() {
  db.customers.clear();
  db.tables.clear();
  db.storage.clear();
  db.failNextUpload = null;
  autoDefaultVariants.clear();
  defaultVariantCounter = 0;
  db.failNextQuery = null;
  db.failQueryOnTable = null;
  db.failNextUpdate = null;
  db.failNextInsert = null;
  db.uniqueViolationOnInsert = null;
  idCounter = 0;
}

/** Stand-in for gen_random_uuid(): stable, readable and unique per test. */
let idCounter = 0;
export function nextId(prefix = '7') {
  idCounter += 1;
  return `${prefix}1111111-1111-4111-8111-${String(idCounter).padStart(12, '0')}`;
}

function insert(table, row) {
  if (table === 'customers') {
    db.customers.set(row.id, row);
    return row;
  }
  if (!db.tables.has(table)) db.tables.set(table, []);
  db.tables.get(table).push(row);
  return row;
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// Each one mirrors the columns its migration declares, so a handler reading a
// column that does not exist gets undefined here too.

/** A complete customers row (migration 0003). */
export function customerRow(overrides = {}) {
  return {
    id: CUSTOMER_ID,
    email: 'test.customer@cpse.local',
    full_name: 'Test Customer',
    phone: '+919876543210',
    avatar_url: null,
    created_at: '2026-09-01T10:00:00.000Z',
    updated_at: '2026-09-01T10:00:00.000Z',
    ...overrides,
  };
}

export const seedCustomer = (overrides = {}) => insert('customers', customerRow(overrides));

/**
 * A merchants row (migration 0024). Defaults to the test customer's id, so a
 * merchant test can sign in with the usual helper; that account is then a shop
 * account and the customer routes refuse it (D-2, revised). A test that needs
 * someone to shop at the same time signs in a separate shopper
 * (helpers/shopping.js, asShopper).
 */
export function seedMerchant(overrides = {}) {
  return insert('merchants', {
    id: CUSTOMER_ID,
    email: 'test.customer@cpse.local',
    full_name: 'Test Merchant',
    phone: '+919876543210',
    created_at: '2026-10-01T09:00:00.000Z',
    updated_at: '2026-10-01T09:00:00.000Z',
    ...overrides,
  });
}

/** A stores row (migrations 0004 + 0019). */
export function storeRow(overrides = {}) {
  return {
    id: STORE_ID,
    slug: 'sharma-kirana',
    name: 'Sharma Kirana Store',
    description: 'Neighbourhood grocery.',
    logo_url: 'https://images.cpse.local/logo.png',
    cover_image_url: null,
    phone: '+919812345601',
    email: 'hello@sharmakirana.local',
    address_line1: '14 Model Town Road',
    address_line2: null,
    city: 'Ludhiana',
    state: 'Punjab',
    postal_code: '141002',
    country: 'IN',
    latitude: '30.900965',
    longitude: '75.857276',
    opening_hours: {
      mon: [{ open: '09:00', close: '21:00' }],
      tue: [{ open: '09:00', close: '21:00' }],
      wed: [{ open: '09:00', close: '21:00' }],
      thu: [{ open: '09:00', close: '21:00' }],
      fri: [{ open: '09:00', close: '21:00' }],
      sat: [{ open: '09:00', close: '21:00' }],
      sun: [],
    },
    timezone: 'Asia/Kolkata',
    pickup_enabled: true,
    delivery_enabled: true,
    min_order_paise: 19900,
    delivery_fee_paise: 2900,
    free_delivery_threshold_paise: null,
    is_active: true,
    // Migration 0025
    owner_id: null,
    is_published: true,
    shop_category: null,
    delivery_radius_km: null,
    accepts_cash: true,
    accepts_online: true,
    next_invoice_number: 1,
    // Migrations 0037, 0039. A seeded store is a published one, so verified.
    khata_enabled: false,
    khata_due_days: 30,
    verification_status: 'verified',
    created_at: '2026-09-01T10:00:00.000Z',
    updated_at: '2026-09-01T10:00:00.000Z',
    ...overrides,
  };
}

export const seedStore = (overrides = {}) => insert('stores', storeRow(overrides));

export function seedCategory(overrides = {}) {
  return insert('categories', {
    id: CATEGORY_ID,
    store_id: STORE_ID,
    name: 'Staples',
    slug: 'staples',
    sort_order: 1,
    is_active: true,
    ...overrides,
  });
}

/**
 * Every product has at least one variant (D-6, migration 0030). seedProduct
 * adds a 'Default' one carrying the product's price and stock, exactly as the
 * backfill does; the first seedProductVariant for that product replaces it.
 *
 * `stock` is accepted in the old shape — a number, or null for "not counted" —
 * and becomes track_inventory plus the variant's quantity_on_hand.
 */
const autoDefaultVariants = new Map();
let defaultVariantCounter = 0;

export function seedProduct(overrides = {}) {
  const { stock = 40, ...rest } = overrides;
  const product = insert('products', {
    id: `31111111-1111-4111-8111-${String(rowsOf('products').length + 1).padStart(12, '0')}`,
    store_id: STORE_ID,
    category_id: CATEGORY_ID,
    name: 'Basmati Rice',
    slug: 'basmati-rice',
    description: 'Aged long-grain basmati.',
    price_paise: 12900,
    mrp_paise: 15000,
    tax_percent: 0,
    unit: 'pcs',
    track_inventory: stock !== null,
    low_stock_threshold: null,
    is_available: true,
    sort_order: rowsOf('products').length + 1,
    ...rest,
  });

  defaultVariantCounter += 1;
  const variant = insert('product_variants', {
    // Own id range, so adding these does not shift any nextId() a test expects.
    id: `51111111-1111-4111-8111-9${String(defaultVariantCounter).padStart(11, '0')}`,
    product_id: product.id,
    store_id: product.store_id,
    name: 'Default',
    sku: null,
    price_paise: product.price_paise,
    mrp_paise: product.mrp_paise ?? null,
    cost_paise: null,
    quantity_on_hand: stock ?? 0,
    reserved_quantity: 0,
    is_available: true,
    sort_order: 0,
  });
  autoDefaultVariants.set(product.id, variant.id);
  return product;
}

/** The variant a single-variant product sells — its Default. */
export const defaultVariantOf = (product) =>
  rowsOf('product_variants').find((row) => row.product_id === product.id);

/**
 * Sets what is on the shelf. Takes a product (its only variant is changed) or
 * a variant row. Replaces the old `product.stock = n`.
 */
export function setStock(row, quantity) {
  const variants = rowsOf('product_variants');
  const variant = variants.find((v) => v.id === row.id) ?? variants.find((v) => v.product_id === row.id);
  variant.quantity_on_hand = quantity;
  return variant;
}

/** Migration 0030's sync_product_price: the product shows its cheapest variant. */
function syncProductPrice(product) {
  const [cheapest] = rowsOf('product_variants')
    .filter((variant) => variant.product_id === product.id)
    .sort(
      (a, b) =>
        Number(b.is_available) - Number(a.is_available) ||
        a.price_paise - b.price_paise ||
        a.sort_order - b.sort_order,
    );
  if (cheapest) {
    product.price_paise = cheapest.price_paise;
    product.mrp_paise = cheapest.mrp_paise ?? null;
  }
}

export function seedProductImage(overrides = {}) {
  return insert('product_images', {
    id: `61111111-1111-4111-8111-${String(rowsOf('product_images').length + 1).padStart(12, '0')}`,
    product_id: null,
    url: 'https://images.cpse.local/product.jpg',
    alt_text: null,
    sort_order: 1,
    ...overrides,
  });
}

export function seedProductVariant(overrides = {}) {
  const { stock = 10, ...rest } = overrides;
  const product = rowsOf('products').find((row) => row.id === rest.product_id) ?? null;

  // A product given real variants no longer has its placeholder Default.
  if (product && autoDefaultVariants.has(product.id)) {
    const placeholder = autoDefaultVariants.get(product.id);
    db.tables.set('product_variants', rowsOf('product_variants').filter((row) => row.id !== placeholder));
    autoDefaultVariants.delete(product.id);
  }
  // Counting is per product now; an uncounted variant means an uncounted product.
  if (product && stock === null) product.track_inventory = false;

  const variant = insert('product_variants', {
    id: nextId('5'),
    product_id: null,
    store_id: product?.store_id ?? STORE_ID,
    name: '1 kg',
    sku: null,
    price_paise: 12900,
    mrp_paise: null,
    cost_paise: null,
    quantity_on_hand: stock ?? 0,
    reserved_quantity: 0,
    is_available: true,
    sort_order: rowsOf('product_variants').length + 1,
    ...rest,
  });
  if (product) syncProductPrice(product);
  return variant;
}

export function seedNotification(overrides = {}) {
  return insert('notifications', {
    id: nextId('a'),
    customer_id: CUSTOMER_ID,
    type: 'order_status_changed',
    title: 'Order CPSE-0001: accepted by the store',
    body: 'The store has accepted your order.',
    payload: {},
    read_at: null,
    created_at: '2026-09-18T10:00:00.000Z',
    ...overrides,
  });
}

export function seedKhataAccount(overrides = {}) {
  return insert('khata_accounts', {
    id: nextId('b'),
    customer_id: CUSTOMER_ID,
    store_id: STORE_ID,
    balance_paise: 0,
    created_at: '2026-09-01T10:00:00.000Z',
    updated_at: '2026-09-01T10:00:00.000Z',
    ...overrides,
  });
}

/**
 * Mirrors the real trigger (migration 0017): inserting a transaction moves the
 * account balance. Without this the mock would let a test assert a balance the
 * database would never produce.
 */
export function seedKhataTransaction(overrides = {}) {
  const row = insert('khata_transactions', {
    id: nextId('c'),
    account_id: null,
    type: 'debit',
    amount_paise: 10000,
    description: null,
    order_id: null,
    occurred_at: '2026-09-10T10:00:00.000Z',
    created_at: '2026-09-10T10:00:00.000Z',
    ...overrides,
  });

  const account = (db.tables.get('khata_accounts') ?? []).find((a) => a.id === row.account_id);
  if (account) {
    account.balance_paise += row.type === 'debit' ? row.amount_paise : -row.amount_paise;
  }
  return row;
}

export function seedSavedStore(overrides = {}) {
  return insert('saved_stores', {
    customer_id: CUSTOMER_ID,
    store_id: STORE_ID,
    created_at: '2026-09-10T10:00:00.000Z',
    ...overrides,
  });
}

// ── Query builder ───────────────────────────────────────────────────────────

/**
 * Enough of PostgREST to run the app's queries. Chainable, and awaitable
 * directly (a list read) or through maybeSingle/single (a row read), matching
 * how supabase-js behaves.
 */
function queryBuilder(table) {
  const state = {
    mode: 'select',
    patch: null,
    rows: null,
    onConflict: null,
    filters: [],
    order: [],
    range: null,
    wantCount: false,
    returning: false,
  };

  const test = ({ op, column, value }, row) => {
    if (op === 'eq') return row[column] === value;
    if (op === 'neq') return row[column] !== value;
    if (op === 'in') return value.includes(row[column]);
    if (op === 'is') return (row[column] ?? null) === value;
    if (op === 'gte') return row[column] >= value;
    if (op === 'lte') return row[column] <= value;
    if (op === 'lt') return row[column] < value;
    if (op === 'ilike') {
      const text = row[column];
      if (typeof text !== 'string') return false;
      return text.toLowerCase().includes(String(value).toLowerCase());
    }
    if (op === 'or') return value.some((condition) => test(condition, row));
    throw new Error(`Unsupported filter "${op}"`);
  };

  const matches = (row) => state.filters.every((filter) => test(filter, row));

  /**
   * Parses PostgREST's `or=` grammar for the handful of forms we emit,
   * e.g. `name.ilike.%rice%,description.ilike.%rice%`. Escaped wildcards are
   * unescaped here so a query containing a literal `%` does not match
   * everything — which is exactly what escapeSearchTerm is there to prevent.
   */
  // PostgREST's or-list: commas separate conditions, except inside in.(…).
  const splitTopLevel = (expression) => {
    const parts = [];
    let depth = 0;
    let current = '';
    for (const char of expression) {
      if (char === '(') depth += 1;
      if (char === ')') depth -= 1;
      if (char === ',' && depth === 0) {
        parts.push(current);
        current = '';
      } else current += char;
    }
    parts.push(current);
    return parts;
  };
  const parseOr = (expression) =>
    splitTopLevel(expression).map((part) => {
      const [column, op, ...rest] = part.split('.');
      const raw = rest.join('.');
      if (op === 'in') return { op, column, value: raw.replace(/^\(|\)$/g, '').split(',') };
      const value = op === 'ilike' ? raw.replace(/^%|%$/g, '').replace(/\\(.)/g, '$1') : raw;
      return { op, column, value };
    });

  function applyPatch(row) {
    // The real table has a trigger that always moves updated_at.
    Object.assign(row, state.patch, { updated_at: new Date().toISOString() });
    return row;
  }

  async function run({ single = false } = {}) {
    const failure =
      state.mode === 'update' ? 'failNextUpdate' :
      state.mode === 'select' ? 'failNextQuery' : 'failNextInsert';

    if (db[failure]) {
      const error = db[failure];
      db[failure] = null;
      return { data: null, error, count: null };
    }

    if (state.mode === 'select' && db.failQueryOnTable?.table === table) {
      const { error } = db.failQueryOnTable;
      db.failQueryOnTable = null;
      return { data: null, error, count: null };
    }

    if (state.mode === 'insert' || state.mode === 'upsert') {
      if (db.uniqueViolationOnInsert) {
        const error = db.uniqueViolationOnInsert;
        db.uniqueViolationOnInsert = null;
        return { data: null, error, count: null };
      }

      const written = state.rows.map((row) => {
        const conflictKeys = state.onConflict?.split(',').map((key) => key.trim());
        const existing = conflictKeys
          ? rowsOf(table).find((candidate) =>
              conflictKeys.every((key) => candidate[key] === row[key]))
          : null;

        if (existing) {
          Object.assign(existing, row, { updated_at: new Date().toISOString() });
          return existing;
        }

        const created = {
          id: row.id ?? nextId(),
          ...(COLUMN_DEFAULTS[table]?.() ?? {}),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          ...row,
        };
        insert(table, created);
        return created;
      });

      if (single) return { data: copy(written[0] ?? null), error: null, count: null };
      return { data: state.returning ? written.map(copy) : null, error: null, count: null };
    }

    let rows = rowsOf(table).filter(matches);

    if (state.mode === 'update') {
      const before = new Map(rows.map((row) => [row.id, row.status]));
      const updated = rows.map(applyPatch);
      // Migration 0030's trigger: an order reaching an end state releases or
      // fulfils its reservation in the same statement.
      if (table === 'orders') {
        for (const row of updated) {
          if (before.get(row.id) !== row.status) applyOrderStockMovement(row);
        }
      }
      // Migration 0030's sync_product_price: a variant edit reprices its product.
      if (table === 'product_variants') {
        for (const productId of new Set(updated.map((row) => row.product_id))) {
          const product = rowsOf('products').find((row) => row.id === productId);
          if (product) syncProductPrice(product);
        }
      }
      if (single) return { data: copy(updated[0] ?? null), error: null, count: null };
      return { data: state.returning ? updated.map(copy) : null, error: null, count: null };
    }

    if (state.mode === 'delete') {
      const survivors = rowsOf(table).filter((row) => !matches(row));
      db.tables.set(table, survivors);
      if (single) return { data: copy(rows[0] ?? null), error: null, count: null };
      return { data: state.returning ? rows.map(copy) : null, error: null, count: rows.length };
    }

    for (const { column, ascending } of [...state.order].reverse()) {
      rows = [...rows].sort((a, b) => {
        const left = a[column];
        const right = b[column];
        if (left === right) return 0;
        const result = left > right ? 1 : -1;
        return ascending ? result : -result;
      });
    }

    // count is the total BEFORE the range is applied, as PostgREST reports it.
    const count = state.wantCount ? rows.length : null;
    if (state.range) rows = rows.slice(state.range.from, state.range.to + 1);

    // PostgREST answers with JSON, so a caller holds a snapshot and never a
    // live reference into the table. Copying here is what makes a service that
    // reads a row, writes it, and then re-reads its own stale variable behave
    // the same in tests as in production.
    if (single) return { data: copy(rows[0] ?? null), error: null, count };
    return { data: rows.map(copy), error: null, count };
  }

  const filter = (op) => (column, value) => {
    state.filters.push({ op, column, value });
    return chain;
  };

  const chain = {
    select(_columns, options = {}) {
      if (options.count) state.wantCount = true;
      // A select() AFTER a write is PostgREST's "return the affected rows".
      if (state.mode !== 'select') state.returning = true;
      return chain;
    },
    insert(rows) {
      state.mode = 'insert';
      state.rows = Array.isArray(rows) ? rows : [rows];
      return chain;
    },
    upsert(rows, { onConflict } = {}) {
      state.mode = 'upsert';
      state.rows = Array.isArray(rows) ? rows : [rows];
      state.onConflict = onConflict ?? null;
      return chain;
    },
    update(patch) {
      state.mode = 'update';
      state.patch = patch;
      return chain;
    },
    delete() {
      state.mode = 'delete';
      return chain;
    },
    eq: filter('eq'),
    neq: filter('neq'),
    in: filter('in'),
    is: filter('is'),
    gte: filter('gte'),
    lte: filter('lte'),
    lt: filter('lt'),
    // A direct `.ilike(col, '%term%')`: the outer wildcards are the pattern,
    // not the text — the same normalising parseOr does for `or=` filters.
    ilike: (column, value) =>
      filter('ilike')(column, String(value).replace(/^%|%$/g, '').replace(/\\(.)/g, '$1')),
    or(expression) {
      state.filters.push({ op: 'or', value: parseOr(expression) });
      return chain;
    },
    order(column, { ascending = true } = {}) {
      state.order.push({ column, ascending });
      return chain;
    },
    range(from, to) {
      state.range = { from, to };
      return chain;
    },
    limit(count) {
      state.range = { from: 0, to: count - 1 };
      return chain;
    },
    maybeSingle: () => run({ single: true }),
    single: () => run({ single: true }),
    // Awaiting the builder itself performs a list read.
    then: (resolve, reject) => run().then(resolve, reject),
  };

  return chain;
}

/**
 * An in-memory stand-in for the `create_order` Postgres function
 * (migrations 0020, 0030), mirroring its behaviour step for step: idempotent
 * replay, order + items + history + payment intent, the stock reservation and
 * its ledger row, the unavailable-item failure, and the cart being checked out.
 *
 * The SQL itself is tested against real Postgres in tests/stockSql.test.js;
 * this stand-in is what lets the API-level tests exercise the contract.
 */
export function createOrderRpc({ payload }) {
  const rows = (table) => {
    if (!db.tables.has(table)) db.tables.set(table, []);
    return db.tables.get(table);
  };

  if (payload.idempotency_key) {
    const existing = rows('orders').find(
      (order) =>
        order.customer_id === payload.customer_id &&
        order.idempotency_key === payload.idempotency_key,
    );
    if (existing) {
      return {
        data: { order_id: existing.id, order_number: existing.order_number, replayed: true },
        error: null,
      };
    }
  }

  const now = new Date().toISOString();
  const order = {
    id: nextId('0'),
    order_number: `CPSE-260918-${String(rows('orders').length + 1).padStart(6, '0')}`,
    store_id: payload.store_id,
    customer_id: payload.customer_id,
    fulfilment_mode: payload.fulfilment_mode,
    status: payload.status,
    payment_status: payload.payment_status,
    payment_method: payload.payment_method ?? (payload.payment ? 'online' : 'cash'),
    cancelled_by: null,
    address_id: payload.address_id ?? null,
    delivery_address: payload.delivery_address ?? null,
    store_snapshot: payload.store_snapshot ?? null,
    subtotal_paise: payload.subtotal_paise,
    discount_paise: payload.discount_paise,
    delivery_fee_paise: payload.delivery_fee_paise,
    tax_paise: payload.tax_paise,
    total_paise: payload.total_paise,
    customer_note: payload.customer_note ?? null,
    cancellation_reason: null,
    idempotency_key: payload.idempotency_key ?? null,
    placed_at: now,
    completed_at: null,
    cancelled_at: null,
    created_at: now,
    updated_at: now,
  };

  // The function raises before committing anything, so nothing is written
  // until every line has passed its availability and stock check. Lines are
  // checked and reserved in variant order, as the SQL does.
  const items = [];
  const reservations = [];
  const lines = [...payload.items].sort((a, b) => String(a.variant_id).localeCompare(String(b.variant_id)));
  for (const item of lines) {
    const variant = rows('product_variants').find((row) => row.id === item.variant_id) ?? null;
    const product = rows('products').find((row) => row.id === item.product_id) ?? null;

    const available =
      variant && product ? variant.quantity_on_hand - variant.reserved_quantity : 0;
    const unavailable =
      !variant ||
      !product ||
      variant.product_id !== product.id ||
      product.store_id !== payload.store_id ||
      !product.is_available ||
      !variant.is_available ||
      (product.track_inventory && available < item.quantity);

    if (unavailable) {
      return {
        data: null,
        error: { code: 'P0001', message: `ITEM_UNAVAILABLE:${item.product_name}` },
      };
    }

    // The order_items_line_total_matches CHECK (migration 0030).
    if (item.line_total_paise !== item.unit_price_paise * item.quantity + (item.tax_paise ?? 0)) {
      return {
        data: null,
        error: { code: '23514', message: 'violates check constraint "order_items_line_total_matches"' },
      };
    }

    if (product.track_inventory) reservations.push({ variant, product, quantity: item.quantity });

    items.push({
      id: nextId('e'),
      order_id: order.id,
      product_id: item.product_id,
      variant_id: item.variant_id,
      product_name: item.product_name,
      variant_name: item.variant_name ?? null,
      sku: item.sku ?? null,
      image_url: item.image_url ?? null,
      unit_price_paise: item.unit_price_paise,
      quantity: item.quantity,
      tax_percent: item.tax_percent ?? 0,
      tax_paise: item.tax_paise ?? 0,
      line_total_paise: item.line_total_paise,
      created_at: new Date().toISOString(),
    });
  }

  for (const { variant, product, quantity } of reservations) {
    variant.reserved_quantity += quantity;
    rows('inventory_ledger').push({
      id: nextId('9'),
      store_id: payload.store_id,
      product_id: product.id,
      variant_id: variant.id,
      movement_type: 'order_reserved',
      on_hand_change: 0,
      reserved_change: quantity,
      on_hand_after: variant.quantity_on_hand,
      reserved_after: variant.reserved_quantity,
      reference_type: 'order',
      reference_id: order.id,
      performed_by_type: 'customer',
      performed_by_id: payload.customer_id,
      created_at: now,
    });
  }

  rows('orders').push(order);
  rows('order_items').push(...items);
  rows('order_status_history').push({
    id: nextId('f'),
    order_id: order.id,
    from_status: null,
    to_status: payload.status,
    note: payload.history_note ?? null,
    changed_by: 'customer',
    created_at: now,
  });

  if (payload.payment) {
    rows('payments').push({
      id: nextId('a'),
      order_id: order.id,
      provider: payload.payment.provider,
      provider_ref: null,
      amount_paise: payload.payment.amount_paise,
      currency: payload.payment.currency ?? 'INR',
      status: payload.payment.status ?? 'pending',
      raw_payload: {},
      failure_reason: null,
      paid_at: null,
      created_at: now,
      updated_at: now,
    });
  }

  if (payload.cart_id) {
    const cart = rows('carts').find((row) => row.id === payload.cart_id);
    if (cart) cart.checked_out_at = now;
    db.tables.set(
      'cart_items',
      rows('cart_items').filter((row) => row.cart_id !== payload.cart_id),
    );
  }

  return {
    data: { order_id: order.id, order_number: order.order_number, replayed: false },
    error: null,
  };
}

/**
 * Stand-ins for the catalogue functions (migration 0031): the same writes,
 * in the same order, with the same refusals the SQL raises. The SQL itself
 * is tested against real Postgres in tests/catalogueSql.test.js.
 */
const tableRows = (table) => {
  if (!db.tables.has(table)) db.tables.set(table, []);
  return db.tables.get(table);
};

function uniqueViolation(constraint) {
  return { code: '23505', message: `duplicate key value violates unique constraint "${constraint}"` };
}

export function addProductVariantsRpc({ payload }) {
  const product = tableRows('products').find(
    (row) => row.id === payload.product_id && row.store_id === payload.store_id,
  );
  if (!product) return { data: null, error: { code: 'P0002', message: 'PRODUCT_NOT_FOUND' } };

  const siblings = tableRows('product_variants').filter((row) => row.product_id === product.id);
  const storeSkus = tableRows('product_variants')
    .filter((row) => row.store_id === product.store_id && row.sku)
    .map((row) => row.sku.toLowerCase());

  let sortOrder = siblings.reduce((max, row) => Math.max(max, row.sort_order), -1) + 1;
  const created = [];
  for (const variant of payload.variants) {
    if (siblings.some((row) => row.name.toLowerCase() === variant.name.toLowerCase())) {
      return { data: null, error: uniqueViolation('product_variants_product_name_key') };
    }
    if (variant.sku && storeSkus.includes(variant.sku.toLowerCase())) {
      return { data: null, error: uniqueViolation('product_variants_store_sku_key') };
    }
    const opening = product.track_inventory ? variant.opening_quantity ?? 0 : 0;
    created.push({
      id: nextId('5'),
      product_id: product.id,
      store_id: product.store_id,
      name: variant.name,
      sku: variant.sku ?? null,
      barcode: variant.barcode ?? null,
      weight_grams: variant.weight_grams ?? null,
      price_paise: variant.price_paise,
      mrp_paise: variant.mrp_paise ?? null,
      cost_paise: variant.cost_paise ?? null,
      quantity_on_hand: opening,
      reserved_quantity: 0,
      version: 0,
      is_available: true,
      sort_order: sortOrder,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    sortOrder += 1;
  }

  for (const variant of created) {
    tableRows('product_variants').push(variant);
    if (variant.quantity_on_hand > 0) {
      tableRows('inventory_ledger').push({
        id: nextId('9'),
        store_id: product.store_id,
        product_id: product.id,
        variant_id: variant.id,
        movement_type: 'stock_in',
        on_hand_change: variant.quantity_on_hand,
        reserved_change: 0,
        on_hand_after: variant.quantity_on_hand,
        reserved_after: 0,
        unit_cost_paise: variant.cost_paise,
        reason: 'Opening stock',
        reference_type: null,
        reference_id: null,
        performed_by_type: 'merchant',
        performed_by_id: payload.merchant_id,
        created_at: new Date().toISOString(),
      });
    }
  }
  syncProductPrice(product);
  return { data: created.map((variant) => variant.id), error: null };
}

export function replaceProductImagesRpc({ payload }) {
  db.tables.set('product_images', tableRows('product_images').filter((row) => row.product_id !== payload.product_id));
  (payload.images ?? []).forEach((image, index) => {
    tableRows('product_images').push({
      id: nextId('6'),
      product_id: payload.product_id,
      url: image.url,
      alt_text: image.alt_text ?? null,
      sort_order: index,
      created_at: new Date().toISOString(),
    });
  });
  return { data: null, error: null };
}

export function createProductRpc({ payload }) {
  // The unique index is partial — archived products free their slug (0034).
  if (tableRows('products').some((row) => row.store_id === payload.store_id && row.slug === payload.slug && !row.archived_at)) {
    return { data: null, error: uniqueViolation('products_store_slug_key') };
  }
  const [cheapest] = [...payload.variants].sort((a, b) => a.price_paise - b.price_paise);
  const product = {
    id: nextId('3'),
    store_id: payload.store_id,
    category_id: payload.category_id ?? null,
    name: payload.name,
    slug: payload.slug,
    description: payload.description ?? null,
    price_paise: cheapest.price_paise,
    mrp_paise: cheapest.mrp_paise ?? null,
    tax_percent: payload.tax_percent ?? 0,
    unit: payload.unit ?? 'pcs',
    track_inventory: payload.track_inventory ?? true,
    low_stock_threshold: payload.low_stock_threshold ?? null,
    is_available: true,
    sort_order: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  tableRows('products').push(product);

  // One transaction in SQL: a refused variant takes the product with it.
  const variants = addProductVariantsRpc({
    payload: { store_id: payload.store_id, product_id: product.id, merchant_id: payload.merchant_id, variants: payload.variants },
  });
  if (variants.error) {
    db.tables.set('products', tableRows('products').filter((row) => row.id !== product.id));
    return variants;
  }
  replaceProductImagesRpc({ payload: { product_id: product.id, images: payload.images } });
  return { data: product.id, error: null };
}

/**
 * Stand-in for record_stock_movement (migration 0032): the same checks, in the
 * same order, raising the same codes. tests/inventorySql.test.js tests the SQL.
 */
export function recordStockMovementRpc({ payload }) {
  const fail = (message, code = 'P0001') => ({ data: null, error: { code, message } });

  const variant = tableRows('product_variants').find((row) => row.id === payload.variant_id);
  const product = variant && tableRows('products').find((row) => row.id === variant.product_id);
  if (!variant || !product || product.store_id !== payload.store_id) return fail('VARIANT_NOT_FOUND', 'P0002');
  if (!product.track_inventory) return fail('NOT_TRACKED');

  const available = variant.quantity_on_hand - variant.reserved_quantity;
  let change;
  if (payload.kind === 'stock_in') change = payload.quantity;
  else if (payload.kind === 'stock_out') {
    if (payload.quantity > available) return fail(`INSUFFICIENT_STOCK:${available}`);
    change = -payload.quantity;
  } else {
    if (payload.new_quantity < variant.reserved_quantity) return fail(`BELOW_RESERVED:${variant.reserved_quantity}`);
    change = payload.new_quantity - variant.quantity_on_hand;
    if (change === 0) return fail('NO_CHANGE');
  }

  variant.quantity_on_hand += change;
  const entry = {
    id: nextId('9'),
    store_id: payload.store_id,
    product_id: product.id,
    variant_id: variant.id,
    movement_type: payload.kind,
    on_hand_change: change,
    reserved_change: 0,
    on_hand_after: variant.quantity_on_hand,
    reserved_after: variant.reserved_quantity,
    unit_cost_paise: payload.unit_cost_paise ?? null,
    reason: payload.reason || null,
    notes: payload.notes || null,
    reference_type: null,
    reference_id: null,
    performed_by_type: 'merchant',
    performed_by_id: payload.merchant_id,
    created_at: new Date().toISOString(),
  };
  tableRows('inventory_ledger').push(entry);
  return { data: { ledger_id: entry.id }, error: null };
}

/**
 * Stand-in for delete_store (migration 0035): refuses while an order is in
 * progress, otherwise removes the store and every row that hangs off it.
 * tests/storeDeleteSql.test.js tests the SQL itself.
 */
export function deleteStoreRpc({ p_store_id: storeId }) {
  if (!tableRows('stores').some((row) => row.id === storeId)) {
    return { data: null, error: { code: 'P0002', message: 'STORE_NOT_FOUND' } };
  }
  const open = tableRows('orders').some(
    (row) => row.store_id === storeId && !['completed', 'cancelled', 'rejected'].includes(row.status),
  );
  if (open) return { data: null, error: { code: 'P0001', message: 'ORDERS_IN_PROGRESS' } };

  const remove = (table, gone) => db.tables.set(table, tableRows(table).filter((row) => !gone(row)));
  const ids = (table) => new Set(tableRows(table).filter((row) => row.store_id === storeId).map((row) => row.id));
  const products = ids('products');
  const orders = ids('orders');
  const sales = ids('sales');
  const carts = ids('carts');
  const khata = ids('khata_accounts');

  remove('product_images', (row) => products.has(row.product_id));
  remove('product_variants', (row) => products.has(row.product_id));
  remove('cart_items', (row) => carts.has(row.cart_id));
  for (const table of ['order_items', 'order_status_history', 'payments']) remove(table, (row) => orders.has(row.order_id));
  remove('sale_items', (row) => sales.has(row.sale_id));
  remove('khata_transactions', (row) => khata.has(row.account_id));
  for (const table of KNOWN_TABLES) remove(table, (row) => row.store_id === storeId);
  remove('stores', (row) => row.id === storeId);
  return { data: null, error: null };
}

/**
 * Stand-in for create_sale (migration 0033): idempotent replay, invoice number
 * from the store's counter, available-stock check, deduction and ledger rows.
 * tests/salesSql.test.js tests the SQL itself.
 */
export function createSaleRpc({ payload }) {
  const existing = tableRows('sales').find(
    (row) => payload.idempotency_key && row.store_id === payload.store_id && row.idempotency_key === payload.idempotency_key,
  );
  if (existing) return { data: { sale_id: existing.id, replayed: true }, error: null };

  const lines = [...payload.items].sort((a, b) => String(a.variant_id).localeCompare(String(b.variant_id)));
  const checked = [];
  for (const item of lines) {
    const variant = tableRows('product_variants').find((row) => row.id === item.variant_id);
    const product = variant && tableRows('products').find((row) => row.id === variant.product_id);
    if (!variant || !product || product.store_id !== payload.store_id) {
      return { data: null, error: { code: 'P0002', message: 'VARIANT_NOT_FOUND' } };
    }
    const available = variant.quantity_on_hand - variant.reserved_quantity;
    if (product.track_inventory && available < item.quantity) {
      return { data: null, error: { code: 'P0001', message: `INSUFFICIENT_STOCK:${item.product_name}:${available}` } };
    }
    checked.push({ item, variant, product });
  }

  const store = tableRows('stores').find((row) => row.id === payload.store_id);
  const invoice = store.next_invoice_number ?? 1;
  store.next_invoice_number = invoice + 1;

  const now = new Date().toISOString();
  const sale = {
    id: nextId('8'),
    store_id: payload.store_id,
    invoice_number: `INV-${String(invoice).padStart(6, '0')}`,
    idempotency_key: payload.idempotency_key ?? null,
    payment_method: payload.payment_method,
    customer_name: payload.customer_name ?? null,
    customer_phone: payload.customer_phone ?? null,
    notes: payload.notes ?? null,
    subtotal_paise: payload.subtotal_paise,
    discount_paise: payload.discount_paise,
    tax_paise: payload.tax_paise,
    total_paise: payload.total_paise,
    performed_by: payload.merchant_id,
    created_at: now,
  };
  tableRows('sales').push(sale);

  for (const { item, variant, product } of checked) {
    tableRows('sale_items').push({
      id: nextId('e'),
      sale_id: sale.id,
      product_id: product.id,
      variant_id: variant.id,
      product_name: item.product_name,
      variant_name: item.variant_name ?? null,
      sku: item.sku ?? null,
      quantity: item.quantity,
      unit_price_paise: item.unit_price_paise,
      tax_percent: item.tax_percent ?? 0,
      tax_paise: item.tax_paise ?? 0,
      line_total_paise: item.line_total_paise,
      created_at: now,
    });
    if (product.track_inventory) {
      variant.quantity_on_hand -= item.quantity;
      tableRows('inventory_ledger').push({
        id: nextId('9'),
        store_id: payload.store_id,
        product_id: product.id,
        variant_id: variant.id,
        movement_type: 'sale',
        on_hand_change: -item.quantity,
        reserved_change: 0,
        on_hand_after: variant.quantity_on_hand,
        reserved_after: variant.reserved_quantity,
        unit_cost_paise: null,
        reason: null,
        notes: null,
        reference_type: 'sale',
        reference_id: sale.id,
        performed_by_type: 'merchant',
        performed_by_id: payload.merchant_id,
        created_at: now,
      });
    }
  }
  return { data: { sale_id: sale.id, replayed: false }, error: null };
}

/** Supabase Storage, in memory: enough of the client for lib/imageUpload.js. */
function storageBucket(bucket) {
  return {
    upload: vi.fn(async (path, body, options = {}) => {
      if (db.failNextUpload) {
        const error = db.failNextUpload;
        db.failNextUpload = null;
        return { data: null, error };
      }
      db.storage.set(`${bucket}/${path}`, { body, contentType: options.contentType ?? null });
      return { data: { path }, error: null };
    }),
    remove: vi.fn(async (paths) => {
      for (const path of paths) db.storage.delete(`${bucket}/${path}`);
      return { data: paths.map((name) => ({ name })), error: null };
    }),
    getPublicUrl: (path) => ({
      data: { publicUrl: `https://storage.test/storage/v1/object/public/${bucket}/${path}` },
    }),
  };
}

/**
 * Stand-in for the orders_apply_stock_movement trigger (migration 0030). Reads
 * what the order still holds from the ledger and releases it (rejected,
 * cancelled) or takes it off the shelf (completed), logging each move.
 */
function applyOrderStockMovement(order) {
  const movement =
    order.status === 'cancelled' || order.status === 'rejected'
      ? 'order_released'
      : order.status === 'completed'
        ? 'order_fulfilled'
        : null;
  if (!movement) return;

  const ledger = db.tables.get('inventory_ledger') ?? [];
  const held = new Map();
  for (const entry of ledger) {
    if (entry.reference_type !== 'order' || entry.reference_id !== order.id) continue;
    held.set(entry.variant_id, {
      productId: entry.product_id,
      quantity: (held.get(entry.variant_id)?.quantity ?? 0) + entry.reserved_change,
    });
  }

  for (const [variantId, { productId, quantity }] of held) {
    if (quantity <= 0) continue;
    const variant = rowsOf('product_variants').find((row) => row.id === variantId);
    variant.reserved_quantity -= quantity;
    if (movement === 'order_fulfilled') variant.quantity_on_hand -= quantity;
    ledger.push({
      id: nextId('9'),
      store_id: order.store_id,
      product_id: productId,
      variant_id: variantId,
      movement_type: movement,
      on_hand_change: movement === 'order_fulfilled' ? -quantity : 0,
      reserved_change: -quantity,
      on_hand_after: variant.quantity_on_hand,
      reserved_after: variant.reserved_quantity,
      reference_type: 'order',
      reference_id: order.id,
      performed_by_type: 'system',
      performed_by_id: null,
      created_at: new Date().toISOString(),
    });
  }
  db.tables.set('inventory_ledger', ledger);
}

/**
 * Stand-in for public.khata_statement (migration 0021): the opening balance
 * before the period, the debit and credit totals inside it, and the closing
 * balance. Implemented over the same rows the SQL would read, so a service that
 * passes the wrong account id or forgets a bound fails here too.
 */
export function khataStatementRpc({ p_account_id, p_from = null, p_to = null }) {
  const rows = (db.tables.get('khata_transactions') ?? []).filter(
    (row) => row.account_id === p_account_id,
  );

  const delta = (row) => (row.type === 'debit' ? row.amount_paise : -row.amount_paise);

  // No lower bound means nothing precedes the period, so it opens at zero.
  const opening = p_from
    ? rows.filter((row) => row.occurred_at < p_from).reduce((sum, row) => sum + delta(row), 0)
    : 0;

  const inPeriod = rows.filter(
    (row) => (!p_from || row.occurred_at >= p_from) && (!p_to || row.occurred_at <= p_to),
  );

  const debit = inPeriod
    .filter((row) => row.type === 'debit')
    .reduce((sum, row) => sum + row.amount_paise, 0);
  const credit = inPeriod
    .filter((row) => row.type === 'credit')
    .reduce((sum, row) => sum + row.amount_paise, 0);

  return {
    data: [
      {
        opening_paise: opening,
        debit_paise: debit,
        credit_paise: credit,
        closing_paise: opening + debit - credit,
        txn_count: inPeriod.length,
      },
    ],
    error: null,
  };
}

export function createSupabaseMock() {
  return {
    supabaseAdmin: {
      auth: {
        getUser: vi.fn(),
        admin: { signOut: vi.fn().mockResolvedValue({ error: null }) },
      },
      storage: { from: (bucket) => storageBucket(bucket) },
      from: vi.fn((table) => {
        if (!KNOWN_TABLES.includes(table)) throw new Error(`No mock for table "${table}"`);
        return queryBuilder(table);
      }),
      // Order creation goes through a Postgres function (checklist 7.6), which
      // only Supabase can run. Here it is staged per test so the surrounding
      // contract — idempotency replay, pre-flight validation, error mapping —
      // is what gets exercised.
      rpc: vi.fn(async (name, args) => {
        if (name === 'create_order') return createOrderRpc(args);
        if (name === 'khata_statement') return khataStatementRpc(args);
        if (name === 'create_product') return createProductRpc(args);
        if (name === 'add_product_variants') return addProductVariantsRpc(args);
        if (name === 'replace_product_images') return replaceProductImagesRpc(args);
        if (name === 'record_stock_movement') return recordStockMovementRpc(args);
        if (name === 'create_sale' || name === 'record_counter_sale') return createSaleRpc(args);
        if (name === 'delete_store') return deleteStoreRpc(args);
        throw new Error(`No mock for RPC "${name}"`);
      }),
    },
    supabaseAnon: {
      auth: {
        signUp: vi.fn(),
        signInWithPassword: vi.fn(),
        refreshSession: vi.fn(),
        resetPasswordForEmail: vi.fn().mockResolvedValue({ data: {}, error: null }),
      },
    },
    createUserClient: vi.fn(() => ({
      auth: { updateUser: vi.fn().mockResolvedValue({ data: { user: { id: CUSTOMER_ID } }, error: null }) },
    })),
  };
}

/** Shapes a Supabase session the way the auth server returns one. */
export function sessionFixture(overrides = {}) {
  return {
    access_token: 'access-token-abc',
    refresh_token: 'refresh-token-xyz',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: 1789000000,
    ...overrides,
  };
}

/** A Supabase AuthError carries a numeric `status` alongside the message. */
export function authError(message, status = 400) {
  return Object.assign(new Error(message), { message, status, name: 'AuthApiError' });
}
