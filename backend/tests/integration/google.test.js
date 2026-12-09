/**
 * Google Maps for shops, Phase 1, against real Postgres:
 *   - permanent shop links (migration 0056): an old slug still opens the shop,
 *     no other shop can take it, and a shop can go back to its own;
 *   - the guided Google Maps flow (migration 0057): off until an admin turns it
 *     on, prefilled details, honest status rules, an append-only history,
 *     merchant isolation, and the admin list with its permissions.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/supabase.js', async () => {
  const { createPgSupabase } = await import('../helpers/pgSupabase.js');
  return createPgSupabase();
});

const { resetDatabase, sql } = await import('../helpers/pgSupabase.js');
const flow = await import('./flow.js');
const { call, expectStatus } = flow;

beforeEach(async () => {
  await resetDatabase();
});

const MAPS_URL = 'https://maps.app.goo.gl/AbCdEf123';

async function adminWith(role, name = role) {
  const admin = await flow.newAdmin({ fullName: name });
  await sql('update platform_admins set role = $2 where id = $1', [admin.id, role]);
  return admin;
}

async function switchOn() {
  const ops = await adminWith('operations', 'Ops');
  expectStatus(await call('put', '/admin/google/settings', ops.auth, { isEnabled: true }), 200);
  return ops;
}

const googlePath = (shop) => `/merchant/stores/${shop.store.id}/google`;

/** Publish, unpublish, rename the link, publish again. */
async function renameLink(shop, slug) {
  expectStatus(await call('post', `/merchant/stores/${shop.store.id}/unpublish`, shop.merchant), 200);
  expectStatus(await call('patch', `/merchant/stores/${shop.store.id}`, shop.merchant, { slug }), 200);
  expectStatus(await call('post', `/merchant/stores/${shop.store.id}/publish`, shop.merchant), 200);
}

describe('permanent shop links (0056)', () => {
  it('an old link still opens the shop, with the current slug to redirect to', async () => {
    const shop = await flow.openShop({ name: 'Sharma Kirana' });
    await flow.addSimpleProduct(shop, { name: 'Toor Dal' });
    await flow.publish(shop);
    const oldSlug = shop.store.slug;
    await renameLink(shop, 'sharma-kirana-ludhiana');

    const { store } = expectStatus(await call('get', `/stores/${oldSlug}`), 200);
    expect(store.slug).toBe('sharma-kirana-ludhiana');
    const products = expectStatus(await call('get', `/stores/${oldSlug}/products`), 200);
    expect(products.products.map((p) => p.name)).toEqual(['Toor Dal']);
    expect((await call('get', '/stores/sharma-kirana-ludhiana')).status).toBe(200);
  });

  it('an old link of an unpublished shop is still a 404', async () => {
    const shop = await flow.openShop();
    await flow.publish(shop);
    const oldSlug = shop.store.slug;
    await renameLink(shop, 'new-link');
    expectStatus(await call('post', `/merchant/stores/${shop.store.id}/unpublish`, shop.merchant), 200);
    expect((await call('get', `/stores/${oldSlug}`)).status).toBe(404);
  });

  it('no other shop can take a slug that still leads to a shop', async () => {
    const first = await flow.openShop({ name: 'Sharma Kirana' });
    await flow.publish(first);
    const oldSlug = first.store.slug;
    await renameLink(first, 'sharma-kirana-mall-road');

    const second = await flow.openShop({ name: 'Gupta Store' });
    const response = await call('patch', `/merchant/stores/${second.store.id}`, second.merchant, { slug: oldSlug });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('SLUG_TAKEN');

    const created = await call('post', '/merchant/stores', second.merchant, { name: 'Another', slug: oldSlug });
    expect(created.status).toBe(409);
    expect(created.body.error.code).toBe('SLUG_TAKEN');

    // Even a direct write cannot do it: the database refuses too.
    await expect(sql('update stores set slug = $2 where id = $1', [second.store.id, oldSlug])).rejects.toThrow(/taken/);
  });

  it('a shop can go back to its own old slug, and the history follows', async () => {
    const shop = await flow.openShop({ name: 'Sharma Kirana' });
    await flow.publish(shop);
    const original = shop.store.slug;
    await renameLink(shop, 'sharma-two');
    await renameLink(shop, original);

    expect(await sql('select slug from store_slug_history where store_id = $1 order by slug', [shop.store.id])).toEqual([{ slug: 'sharma-two' }]);
    const { store } = expectStatus(await call('get', '/stores/sharma-two'), 200);
    expect(store.slug).toBe(original);
  });
});

describe('Google Maps, merchant (0057)', () => {
  it('shows nothing to do while the feature is off, and refuses changes', async () => {
    const shop = await flow.openShop();
    const { google } = expectStatus(await call('get', googlePath(shop), shop.merchant), 200);
    expect(google).toMatchObject({ available: false, status: 'not_started', path: null, mapsUrl: null, storefrontLinked: false });

    const response = await call('put', googlePath(shop), shop.merchant, { status: 'in_progress', path: 'new_listing' });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('GOOGLE_MAPS_OFF');
  });

  it('prefills the shop details and the permanent link, and lists what Google will ask for', async () => {
    await switchOn();
    const shop = await flow.openShop({ name: 'Sharma Kirana' });
    const { google } = expectStatus(await call('get', googlePath(shop), shop.merchant), 200);
    expect(google.available).toBe(true);
    expect(google.storefrontUrl).toMatch(new RegExp(`/store/${shop.store.slug}$`));
    expect(google.prefill).toMatchObject({
      name: 'Sharma Kirana',
      category: 'grocery',
      phone: '+919876500000',
      website: google.storefrontUrl,
      address: { line1: '12 Mall Road', city: 'Ludhiana', postalCode: '141001' },
      latitude: 30.9,
      longitude: 75.85,
    });
    expect(google.profileGaps).toEqual([]);
    expect(google.isPublished).toBe(false);

    await sql('update stores set phone = null, latitude = null, longitude = null where id = $1', [shop.store.id]);
    const after = expectStatus(await call('get', googlePath(shop), shop.merchant), 200);
    expect(after.google.profileGaps).toEqual(['location', 'phone']);
  });

  it('walks a new listing through to verified, and logs every step', async () => {
    await switchOn();
    const shop = await flow.openShop();

    let { google } = expectStatus(await call('put', googlePath(shop), shop.merchant, { path: 'new_listing', status: 'in_progress' }), 200);
    expect(google).toMatchObject({ status: 'in_progress', path: 'new_listing' });

    ({ google } = expectStatus(await call('put', googlePath(shop), shop.merchant, { status: 'pending_verification', storefrontLinked: true }), 200));
    expect(google).toMatchObject({ status: 'pending_verification', storefrontLinked: true, storefrontLinkOutdated: false });

    ({ google } = expectStatus(await call('put', googlePath(shop), shop.merchant, { status: 'verified', mapsUrl: MAPS_URL }), 200));
    expect(google).toMatchObject({ status: 'verified', mapsUrl: MAPS_URL });

    const history = expectStatus(await call('get', `${googlePath(shop)}/history`, shop.merchant), 200);
    expect(history.events.map((e) => [e.fromStatus, e.toStatus, e.by])).toEqual([
      ['pending_verification', 'verified', 'merchant'],
      ['in_progress', 'pending_verification', 'merchant'],
      [null, 'in_progress', 'merchant'],
    ]);
    await expect(sql('delete from google_connection_events')).rejects.toThrow(/immutable/);
    await expect(sql("update google_connection_events set to_status = 'verified'")).rejects.toThrow(/immutable/);
  });

  it('keeps the record honest: a path before starting, a Maps link before verified, Google links only', async () => {
    await switchOn();
    const shop = await flow.openShop();

    const noPath = await call('put', googlePath(shop), shop.merchant, { status: 'in_progress' });
    expect(noPath.status).toBe(422);
    expect(noPath.body.error.details.issues[0].field).toBe('path');

    expectStatus(await call('put', googlePath(shop), shop.merchant, { path: 'existing_listing', status: 'in_progress' }), 200);
    const noUrl = await call('put', googlePath(shop), shop.merchant, { status: 'verified' });
    expect(noUrl.status).toBe(422);
    expect(noUrl.body.error.details.issues[0].field).toBe('mapsUrl');

    for (const bad of [
      'http://maps.app.goo.gl/x',
      'https://maps.app.goo.gl.evil.example/x',
      'https://google.evil.example/maps/x',
      'https://www.google.com/search?q=shop',
      'https://user@maps.google.com/x',
      'javascript:alert(1)',
    ]) {
      const response = await call('put', googlePath(shop), shop.merchant, { mapsUrl: bad });
      expect(response.status, bad).toBe(422);
    }
    for (const good of [MAPS_URL, 'https://g.page/sharma-kirana', 'https://www.google.com/maps/place/Sharma+Kirana', 'https://maps.google.com/?cid=123']) {
      expectStatus(await call('put', googlePath(shop), shop.merchant, { mapsUrl: good }), 200);
    }

    expect((await call('put', googlePath(shop), shop.merchant, {})).status).toBe(422);
    expect((await call('put', googlePath(shop), shop.merchant, { status: 'live' })).status).toBe(422);
  });

  it('flags a confirmed shop link that has since changed', async () => {
    await switchOn();
    const shop = await flow.openShop();
    await flow.publish(shop);
    expectStatus(await call('put', googlePath(shop), shop.merchant, { path: 'new_listing', status: 'in_progress', storefrontLinked: true }), 200);
    await renameLink(shop, 'brand-new-link');

    const { google } = expectStatus(await call('get', googlePath(shop), shop.merchant), 200);
    expect(google.storefrontUrl).toMatch(/\/store\/brand-new-link$/);
    expect(google.storefrontLinkOutdated).toBe(true);

    // Confirming again records the new link.
    const again = expectStatus(await call('put', googlePath(shop), shop.merchant, { storefrontLinked: true }), 200);
    expect(again.google.storefrontLinkOutdated).toBe(false);
  });

  it('starting over clears everything', async () => {
    await switchOn();
    const shop = await flow.openShop();
    expectStatus(await call('put', googlePath(shop), shop.merchant, { path: 'existing_listing', status: 'verified', mapsUrl: MAPS_URL, storefrontLinked: true }), 200);
    const { google } = expectStatus(await call('put', googlePath(shop), shop.merchant, { status: 'not_started' }), 200);
    expect(google).toMatchObject({ status: 'not_started', path: null, mapsUrl: null, storefrontLinked: false });
  });

  it("another merchant's shop is a 404, never a 403", async () => {
    await switchOn();
    const mine = await flow.openShop({ name: 'Mine' });
    const theirs = await flow.openShop({ name: 'Theirs' });
    expect((await call('get', googlePath(theirs), mine.merchant)).status).toBe(404);
    expect((await call('put', googlePath(theirs), mine.merchant, { path: 'new_listing', status: 'in_progress' })).status).toBe(404);
    expect((await call('get', `${googlePath(theirs)}/history`, mine.merchant)).status).toBe(404);
  });

  it("deleting a shop takes its Google record and history with it", async () => {
    await switchOn();
    const shop = await flow.openShop({ name: 'Gone Soon' });
    expectStatus(await call('put', googlePath(shop), shop.merchant, { path: 'new_listing', status: 'in_progress' }), 200);
    await sql('select delete_store($1)', [shop.store.id]);
    expect(await sql('select count(*)::int as n from google_connection_events')).toEqual([{ n: 0 }]);
    expect(await sql('select count(*)::int as n from google_business_connections')).toEqual([{ n: 0 }]);
  });
});

describe('Google Maps, admin (0057)', () => {
  it('operations switches it on and off; the change is logged', async () => {
    const ops = await adminWith('operations', 'Ops');
    expect(expectStatus(await call('get', '/admin/google/settings', ops.auth), 200)).toEqual({ settings: { isEnabled: false } });
    expectStatus(await call('put', '/admin/google/settings', ops.auth, { isEnabled: true }), 200);
    expectStatus(await call('put', '/admin/google/settings', ops.auth, { isEnabled: true }), 200);
    const log = await sql("select action, details from admin_actions where action = 'google_settings_changed'");
    expect(log).toEqual([{ action: 'google_settings_changed', details: { isEnabled: { from: false, to: true } } }]);
  });

  it('support can look but not switch; finance cannot open it', async () => {
    const support = await adminWith('support');
    const finance = await adminWith('finance');
    expect((await call('get', '/admin/google/connections', support.auth)).status).toBe(200);
    expect((await call('put', '/admin/google/settings', support.auth, { isEnabled: true })).status).toBe(403);
    expect((await call('get', '/admin/google/connections', finance.auth)).status).toBe(403);
  });

  it('lists shops that started, with counts and stalled ones', async () => {
    const ops = await switchOn();
    const fresh = await flow.openShop({ name: 'Fresh Start' });
    const stuck = await flow.openShop({ name: 'Stuck Store' });
    const done = await flow.openShop({ name: 'Done Deal' });
    await flow.openShop({ name: 'Never Started' });

    expectStatus(await call('put', googlePath(fresh), fresh.merchant, { path: 'new_listing', status: 'in_progress' }), 200);
    expectStatus(await call('put', googlePath(stuck), stuck.merchant, { path: 'new_listing', status: 'pending_verification' }), 200);
    expectStatus(await call('put', googlePath(done), done.merchant, { path: 'existing_listing', status: 'verified', mapsUrl: MAPS_URL }), 200);
    await sql("update google_business_connections set status_changed_at = now() - interval '20 days' where store_id = $1", [stuck.store.id]);

    const all = expectStatus(await call('get', '/admin/google/connections', ops.auth), 200);
    expect(all.connections.map((c) => c.store.name)).toEqual(['Stuck Store', 'Fresh Start', 'Done Deal']);
    expect(all.counts).toEqual({ in_progress: 1, pending_verification: 1, verified: 1, disconnected: 0, stalled: 1 });

    const stalled = expectStatus(await call('get', '/admin/google/connections?status=stalled', ops.auth), 200);
    expect(stalled.connections).toHaveLength(1);
    expect(stalled.connections[0]).toMatchObject({ store: { name: 'Stuck Store' }, status: 'pending_verification', stalled: true });

    const verified = expectStatus(await call('get', '/admin/google/connections?status=verified', ops.auth), 200);
    expect(verified.connections[0]).toMatchObject({ store: { name: 'Done Deal' }, mapsUrl: MAPS_URL });
  });
});
