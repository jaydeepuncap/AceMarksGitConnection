/**
 * When Shopify refuses a request for lack of access, the app says why (Shopify's own reason) and which
 * scopes the store granted versus which the app needs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../worker/index';
import { shopifyErrorText } from '../../worker/lib/shopify-graphql';
import { createTestEnv, sessionToken } from '../helpers/env';
import { installFetchMock, json } from '../helpers/fetch-mock';
import { seedShop } from '../helpers/fixtures';

const SHOP = 'alpha.myshopify.com';

describe('shopifyErrorText', () => {
  it("reads Shopify's error text in its different shapes", () => {
    expect(shopifyErrorText('{"errors":"[API] This action requires merchant approval for read_themes scope."}')).toBe(
      '[API] This action requires merchant approval for read_themes scope.',
    );
    expect(shopifyErrorText('{"errors":[{"message":"Access denied"},{"message":"for themes"}]}')).toBe('Access denied for themes');
    expect(shopifyErrorText('Forbidden')).toBe('Forbidden');
    expect(shopifyErrorText('<html>nope</html>')).toBe('');
    expect(shopifyErrorText('')).toBe('');
  });
});

describe('Shopify access denied', () => {
  afterEach(() => vi.unstubAllGlobals());

  const listThemes = async (t: ReturnType<typeof createTestEnv>) =>
    app.request('/api/themes', { headers: { Authorization: `Bearer ${await sessionToken(SHOP)}` } }, t.env, t.ctx);

  it('returns the reason and the granted vs. needed scopes for an HTTP 403', async () => {
    const t = createTestEnv();
    await seedShop(t.env, SHOP);
    const mock = installFetchMock();
    mock.on((req) =>
      req.url.includes('/graphql.json')
        ? json({ errors: '[API] This action requires merchant approval for read_themes scope.' }, { status: 403 })
        : undefined,
    );
    const res = await listThemes(t);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string; details: Record<string, unknown> } };
    expect(body.error.code).toBe('SHOPIFY_ACCESS_DENIED');
    expect(body.error.message).toBe('Shopify refused this request: [API] This action requires merchant approval for read_themes scope.');
    expect(body.error.details).toEqual({
      reason: '[API] This action requires merchant approval for read_themes scope.',
      grantedScopes: ['read_themes', 'write_themes'],
      requiredScopes: t.env.SHOPIFY_SCOPES.split(',').map((s) => s.trim()),
    });
  });

  it('treats an ACCESS_DENIED GraphQL error on reading as missing access, not as the write exemption', async () => {
    const t = createTestEnv();
    await seedShop(t.env, SHOP);
    const mock = installFetchMock();
    mock.on((req) =>
      req.url.includes('/graphql.json')
        ? json({
            errors: [{ message: 'Access denied for themes field. Required access: `read_themes` access scope.', extensions: { code: 'ACCESS_DENIED' } }],
          })
        : undefined,
    );
    const res = await listThemes(t);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('SHOPIFY_ACCESS_DENIED');
  });
});
