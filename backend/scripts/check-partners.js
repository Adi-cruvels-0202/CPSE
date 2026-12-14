/**
 * Checks the Uber Direct and Hubble credentials in backend/.env without
 * booking, buying or charging anything:
 *   - Uber Direct: signs in and asks for one price quote (no delivery is created);
 *   - Hubble: signs in and reads the brand catalogue (no voucher is ordered).
 *
 *   npm run check:partners            # both
 *   npm run check:partners -- uber    # one
 *   npm run check:partners -- hubble
 *
 * Prints only what each partner answered. It never prints a key or secret.
 */
import { env } from '../src/config/env.js';
import * as uber from '../src/modules/delivery/providers/uber.provider.js';
import * as hubble from '../src/modules/vouchers/providers/hubble.provider.js';

const only = process.argv[2];
const set = (name) => (env[name] ? 'set' : 'MISSING');

async function checkUber() {
  console.log('\nUber Direct');
  for (const name of ['UBER_DIRECT_CUSTOMER_ID', 'UBER_DIRECT_CLIENT_ID', 'UBER_DIRECT_CLIENT_SECRET', 'UBER_DIRECT_WEBHOOK_SECRET']) {
    console.log(`  ${name}: ${set(name)}`);
  }
  console.log(`  UBER_DIRECT_MODE: ${env.UBER_DIRECT_MODE}`);
  if (!uber.configured()) return console.log('  Skipped: add the three IDs and the secret first.');
  // Two points about 3 km apart in Bengaluru; change them to your pilot city if Uber does not serve this one.
  const result = await uber.quote({
    pickup: { lat: 12.9716, lng: 77.5946, address: 'MG Road', city: 'Bengaluru' },
    drop: { lat: 12.9352, lng: 77.6245, address: 'Koramangala', city: 'Bengaluru' },
  });
  console.log(result.serviceable
    ? `  OK: signed in and got a quote of ₹${(result.pricePaise / 100).toFixed(2)}, about ${result.etaMinutes} min.`
    : `  Signed in, but no quote: ${result.reason}`);
}

async function checkHubble() {
  console.log('\nHubble');
  for (const name of ['HUBBLE_BASE_URL', 'HUBBLE_CLIENT_ID', 'HUBBLE_CLIENT_SECRET']) console.log(`  ${name}: ${set(name)}`);
  console.log(`  VOUCHER_PROVIDER: ${env.VOUCHER_PROVIDER}`);
  if (!env.HUBBLE_BASE_URL || !env.HUBBLE_CLIENT_ID || !env.HUBBLE_CLIENT_SECRET) return console.log('  Skipped: add the URL, ID and secret first.');
  const brands = await hubble.catalogue();
  console.log(`  OK: read ${brands.length} brands, e.g. ${brands.slice(0, 3).map((b) => b.name).join(', ') || '(none)'}.`);
}

const checks = { uber: checkUber, hubble: checkHubble };
for (const [name, run] of Object.entries(checks)) {
  if (only && only !== name) continue;
  try {
    await run();
  } catch (error) {
    // The adapters' errors say what the partner answered (status, message), not the credentials.
    console.log(`  FAILED: ${error.message}`);
  }
}
console.log('');
process.exit(0);
