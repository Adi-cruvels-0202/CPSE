/**
 * Walks the mounted router tree and reports every route the API actually
 * serves — checklist 10.1, 10.2 and 10.5.
 *
 * The audits built on this are deliberately derived from the app rather than
 * from a list somebody remembered to update: a new endpoint is audited the
 * moment it is mounted, and a route that forgets `requireAuth` or a param
 * schema fails a test instead of shipping.
 */

/** Recovers the literal prefix a sub-router was mounted at, e.g. '/orders'. */
function prefixOf(layer) {
  const match = layer.regexp.source.match(/^\^\\\/([^\\?]*)\\\//);
  if (!match) return '';
  return `/${match[1].replace(/\\\//g, '/')}`;
}

export function collectRoutes(router, prefix = '') {
  const routes = [];

  for (const layer of router.stack) {
    if (layer.route) {
      const path = `${prefix}${layer.route.path}`.replace(/\/+$/, '') || '/';
      for (const method of Object.keys(layer.route.methods)) {
        if (method === '_all') continue;
        routes.push({
          method: method.toUpperCase(),
          path,
          // Named middleware on the route, so an audit can ask what guards it.
          handlers: layer.route.stack.map((entry) => entry.name),
        });
      }
    } else if (layer.name === 'router' && layer.handle?.stack) {
      routes.push(...collectRoutes(layer.handle, `${prefix}${prefixOf(layer)}`));
    }
  }

  return routes;
}

/** The routes that must work with no token at all, and why. */
export const PUBLIC_ROUTES = new Map([
  ['GET /health', 'liveness probe'],
  ['POST /auth/register', 'creating the account'],
  ['POST /auth/login', 'signing in'],
  ['POST /auth/refresh', 'rotating a session'],
  ['POST /auth/forgot-password', 'password reset request'],
  ['POST /auth/reset-password', 'password reset completion'],
  ['POST /merchant/auth/register', 'creating a merchant account'],
  ['POST /merchant/auth/login', 'signing in to the shop app'],
  ['POST /admin/auth/login', 'signing in as a platform reviewer'],
  ['POST /rider/auth/register', 'applying as a CPSE rider'],
  ['POST /rider/auth/login', 'signing in to the rider app'],
  ['POST /delivery/webhooks/:provider', 'delivery partners; refused without their signature over the body'],
  ['GET /whatsapp/webhook', "Meta's one-time webhook check; answers only with the verify token"],
  ['POST /whatsapp/webhook', 'messages from Meta; refused without its signature over the body'],
  ['GET /stores', 'shop directory on the public home page'],
  ['GET /stores/:slug', 'public store page — must open from a shared link'],
  ['GET /stores/:slug/categories', 'public store page'],
  ['GET /stores/:slug/products', 'public store page'],
  ['GET /stores/:slug/products/:productId', 'public product page'],
  ['GET /stores/:slug/search', 'public store search'],
  ['GET /payments/methods', 'shown on checkout before anything exists'],
  ['GET /stores/:slug/offers', "a store's live offers, on its public page"],
  ['GET /stores/:slug/campaigns', "CPSE coin campaigns covering a store, on its public page"],
  ['GET /offers/nearby', 'the local offer banner, before sign-in'],
  ['GET /stores/:slug/smart-search', 'plain-words search on the public store page'],
  ['POST /stores/assistant', 'the home assistant — read-only, recommends shops and compares lists before sign-in'],
  ['POST /stores/:slug/assistant', 'the store page assistant — read-only, personal only when signed in'],
  ['GET /stores/:slug/products/:productId/recommendations', 'bought-together, on the public product page'],
  ['GET /stores/:slug/products/:productId/alternatives', 'similar products, on the public product page'],
  ['POST /payments/webhook/razorpay', 'Razorpay authenticates with an HMAC signature'],
  ['POST /payouts/webhook/razorpayx', 'RazorpayX authenticates with an HMAC signature'],
  ['POST /payments/webhook', 'the gateway authenticates with an HMAC signature'],
]);

export const routeKey = ({ method, path }) => `${method} ${path}`;

/** Substitutes concrete values into a route pattern. */
export function fill(path, values = {}) {
  return path.replace(/:([A-Za-z]+)/g, (_, name) => values[name] ?? values.default ?? 'x');
}

/** Every path parameter in a route, in order. */
export const paramsOf = (path) => [...path.matchAll(/:([A-Za-z]+)/g)].map((match) => match[1]);
