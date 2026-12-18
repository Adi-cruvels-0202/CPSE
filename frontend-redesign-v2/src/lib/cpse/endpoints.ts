// @ts-nocheck
// Ported verbatim from the original CPSE customer app (frontend/customer/src/lib/endpoints.js).
/**
 * Every backend call the app makes, named, in one file.
 *
 * Screens call `endpoints.cart.addItem(...)`, never `api.post('/cart/items')`.
 * That keeps the URL map in one place — the mirror of the backend's own
 * `routes.js` — so a contract change is found here instead of in nine
 * components, and a reader can see the whole API surface at a glance.
 *
 * The `auth` mode on each call is the interesting part, and it matches
 * backend/docs/API.md:
 *
 *   none      credentials and the password-reset pair
 *   optional  public store pages — they must open from a shared link with no
 *             session, and personalise when there is one
 *   required  everything a customer owns
 */
import { api, request } from './api';

function afterCartMutation(requestPromise) {
  return requestPromise.then((result) => {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('cpse:cart-updated'));
    return result;
  });
}

export const endpoints = {
  health: () => request('/health', { auth: 'none' }),

  auth: {
    register: (body) => api.post('/auth/register', body, { auth: 'none' }),
    login: (body) => api.post('/auth/login', body, { auth: 'none' }),
    logout: () => api.post('/auth/logout', undefined),
    forgotPassword: (body) => api.post('/auth/forgot-password', body, { auth: 'none' }),
    resetPassword: (body) => api.post('/auth/reset-password', body, { auth: 'none' }),
  },

  profile: {
    get: () => api.get('/me'),
    update: (body) => api.patch('/me', body),
  },

  stores: {
    list: (query) => api.get('/stores', { auth: 'optional', query }),
    get: (slug) => api.get(`/stores/${slug}`, { auth: 'optional' }),
    categories: (slug) => api.get(`/stores/${slug}/categories`, { auth: 'optional' }),
    products: (slug, query) => api.get(`/stores/${slug}/products`, { auth: 'optional', query }),
    product: (slug, productId) =>
      api.get(`/stores/${slug}/products/${productId}`, { auth: 'optional' }),
    // Live offers and the coupons this visitor may use (public, personal when signed in).
    offers: (slug) => api.get(`/stores/${slug}/offers`, { auth: 'optional' }),
    // CPSE coin campaigns covering this shop right now (public).
    campaigns: (slug) => api.get(`/stores/${slug}/campaigns`, { auth: 'optional' }),
    search: (slug, query) => api.get(`/stores/${slug}/search`, { auth: 'optional', query }),
    save: (storeId) => api.post(`/stores/${storeId}/save`, undefined),
    unsave: (storeId) => api.delete(`/stores/${storeId}/save`),
  },

  savedStores: {
    list: (query) => api.get('/saved-stores', { query }),
  },

  cart: {
    get: (storeId) => api.get('/cart', { query: { storeId } }),
    getAll: () => api.get('/cart/all'),
    addItem: (body) => afterCartMutation(api.post('/cart/items', body)),
    updateItem: (itemId, body) => afterCartMutation(api.patch(`/cart/items/${itemId}`, body)),
    removeItem: (itemId) => afterCartMutation(api.delete(`/cart/items/${itemId}`)),
    clear: (storeId) => afterCartMutation(api.delete('/cart', { query: { storeId } })),
    validate: (body) => api.post('/cart/validate', body),
  },

  addresses: {
    list: () => api.get('/addresses'),
    create: (body) => api.post('/addresses', body),
    get: (id) => api.get(`/addresses/${id}`),
    update: (id, body) => api.patch(`/addresses/${id}`, body),
    remove: (id) => api.delete(`/addresses/${id}`),
    setDefault: (id) => api.post(`/addresses/${id}/default`, undefined),
  },

  checkout: {
    quote: (body) => api.post('/checkout/quote', body),
    groupQuote: (body) => api.post('/checkout/group/quote', body),
    // Saved preferences applied to the current cart: one tap to the review.
    quick: (storeId) => api.post('/checkout/quick', { storeId }),
  },

  orders: {
    // The idempotency key is the caller's to supply — it must survive a retry,
    // so it is generated when the customer opens the review screen, not here.
    // Placing an order empties that shop's cart, so the header count refreshes too.
    create: (body, idempotencyKey) => afterCartMutation(api.post('/orders', body, { idempotencyKey })),
    createGroup: (body, idempotencyKey) => afterCartMutation(api.post('/orders/group', body, { idempotencyKey })),
    list: (query) => api.get('/orders', { query }),
    get: (id) => api.get(`/orders/${id}`),
    // CPSE delivery tracking (migration 0054): rider, status, the code to give them.
    delivery: (id) => api.get(`/orders/${id}/delivery`),
    // A short-lived link to the rider's photo at the door (migration 0058).
    deliveryPhoto: (id) => api.get(`/orders/${id}/delivery/proof-photo`),
    cancel: (id, body) => api.post(`/orders/${id}/cancel`, body ?? {}),
    receipt: (id) => api.get(`/orders/${id}/receipt`),
    reorder: (id) => afterCartMutation(api.post(`/orders/${id}/reorder`, undefined)),
  },

  payments: {
    methods: () => api.get('/payments/methods', { auth: 'optional' }),
    initiate: (orderId) => api.post(`/payments/${orderId}/initiate`, undefined),
    verify: (orderId, body) => api.post(`/payments/${orderId}/verify`, body ?? {}),
  },

  notifications: {
    list: (query) => api.get('/notifications', { query }),
    unreadCount: () => api.get('/notifications/unread-count'),
    markRead: (id) => api.post(`/notifications/${id}/read`, undefined),
    markAllRead: () => api.post('/notifications/read-all', undefined),
    deliveries: (id) => api.get(`/notifications/${id}/deliveries`),
  },

  substitutions: {
    respond: (id, body) => api.post(`/substitutions/${id}/respond`, body),
  },

  // Roadmap §5 P2: what the customer chose to share and to hear about.
  preferences: {
    get: () => api.get('/me/preferences'),
    update: (body) => api.patch('/me/preferences', body),
    stores: () => api.get('/me/store-preferences'),
    store: (storeId) => api.get(`/stores/${storeId}/preferences`),
    setStore: (storeId, body) => api.put(`/stores/${storeId}/preferences`, body),
  },

  // Roadmap §5 P2/P6: repeat shopping, all deterministic.
  shopping: {
    recordEvent: (body) => api.post('/me/events', body),
    recentlyViewed: (query) => api.get('/me/recently-viewed', { query }),
    recentlyPurchased: (query) => api.get('/me/recently-purchased', { query }),
    buyAgain: (query) => api.get('/me/buy-again', { query }),
    smartCart: (storeId) => api.get('/me/smart-cart', { query: { storeId } }),
    addUsual: (storeId, onlyMissing = true) => afterCartMutation(api.post('/me/smart-cart/add', { storeId, onlyMissing })),
    insights: () => api.get('/me/insights'),
    favourites: (query) => api.get('/me/favourites', { query }),
    favourite: (productId) => api.post(`/me/favourites/${productId}`, {}),
    unfavourite: (productId) => api.delete(`/me/favourites/${productId}`),
  },

  lists: {
    list: (query) => api.get('/me/lists', { query }),
    get: (id) => api.get(`/me/lists/${id}`),
    create: (body) => api.post('/me/lists', body),
    update: (id, body) => api.patch(`/me/lists/${id}`, body),
    remove: (id) => api.delete(`/me/lists/${id}`),
    addItem: (id, body) => api.post(`/me/lists/${id}/items`, body),
    updateItem: (id, itemId, body) => api.patch(`/me/lists/${id}/items/${itemId}`, body),
    removeItem: (id, itemId) => api.delete(`/me/lists/${id}/items/${itemId}`),
    addToCart: (id, storeId) => afterCartMutation(api.post(`/me/lists/${id}/add-to-cart`, storeId ? { storeId } : {})),
  },

  // CPSE coins — the platform wallet across every shop (migration 0050).
  rewards: {
    mine: () => api.get('/me/rewards'),
    ledger: (query) => api.get('/me/rewards/ledger', { query }),
  },

  // Refer a friend (migration 0055).
  referral: {
    mine: () => api.get('/me/referral'),
    apply: (code) => api.post('/me/referral/apply', { code }),
  },

  // Brand gift vouchers bought with CPSE coins (migration 0053).
  vouchers: {
    catalogue: () => api.get('/vouchers'),
    mine: (query) => api.get('/me/vouchers', { query }),
    one: (voucherId) => api.get(`/me/vouchers/${voucherId}`),
    // The key must survive a retry, so the caller makes it once per purchase.
    buy: (body, idempotencyKey) => api.post('/me/vouchers', body, { idempotencyKey }),
  },

  loyalty: {
    mine: () => api.get('/me/loyalty'),
    store: (storeId) => api.get(`/stores/${storeId}/loyalty`),
    redeem: (storeId, rewardId) => api.post(`/stores/${storeId}/loyalty/rewards/${rewardId}/redeem`, {}),
  },

  // Roadmap §5 P6: deterministic and read-only — results go through the cart.
  intelligence: {
    homeAssistant: (message, city, compareList = false) => api.post('/stores/assistant', { message, ...(city ? { city } : {}), ...(compareList ? { compareList: true } : {}) }, { auth: 'optional' }),
    smartSearch: (slug, q) => api.get(`/stores/${slug}/smart-search`, { auth: 'optional', query: { q } }),
    assistant: (slug, message) => api.post(`/stores/${slug}/assistant`, { message }, { auth: 'optional' }),
    recommendations: (slug, productId) => api.get(`/stores/${slug}/products/${productId}/recommendations`, { auth: 'optional' }),
    alternatives: (slug, productId) => api.get(`/stores/${slug}/products/${productId}/alternatives`, { auth: 'optional' }),
    proposeBasket: (storeId, text) => api.post(`/stores/${storeId}/basket/propose`, { text }),
    replenishment: () => api.get('/me/replenishment'),
    discover: (storeId) => api.get('/me/discover', { query: { storeId } }),
  },

  offers: {
    nearby: (lat, lng) => api.get('/offers/nearby', { auth: 'none', query: { lat, lng } }),
  },

  // Roadmap §5 P5: questions, special requests, order messages, support.
  conversations: {
    list: (query) => api.get('/conversations', { query }),
    get: (id) => api.get(`/conversations/${id}`),
    start: (body) => api.post('/conversations', body),
    reply: (id, body) => api.post(`/conversations/${id}/messages`, { body }),
    escalate: (id, reason) => api.post(`/conversations/${id}/escalate`, { reason }),
    resolve: (id) => api.post(`/conversations/${id}/resolve`, {}),
  },

  khata: {
    list: () => api.get('/khata'),
    get: (accountId, query) => api.get(`/khata/${accountId}`, { query }),
    statement: (accountId, query) => api.get(`/khata/${accountId}/statement`, { query }),
  },
};
