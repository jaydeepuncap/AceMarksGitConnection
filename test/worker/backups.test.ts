/**
 * Backups of a shop that moved from its generated ID to Shopify's shop ID: the ones made before the
 * move are stored under the previous ID and must still be found (and win, as the true "before").
 */
import { describe, expect, it } from 'vitest';
import { backupKey, readBackup } from '../../worker/sync/executor';
import { createTestEnv } from '../helpers/env';

describe('readBackup', () => {
  it('finds a backup stored under the previous shop ID, else under the current one', async () => {
    const { env } = createTestEnv();
    await env.KV.put(backupKey('old-uuid', 'sync1', 'a.liquid'), 'before');
    await env.KV.put(backupKey('68765432101', 'sync1', 'a.liquid'), 'after');
    await env.KV.put(backupKey('68765432101', 'sync1', 'b.liquid'), 'b-before');
    const shop = { shopId: '68765432101', legacyShopId: 'old-uuid' };
    expect(await readBackup(env.KV, shop, 'sync1', 'a.liquid')).toBe('before');
    expect(await readBackup(env.KV, shop, 'sync1', 'b.liquid')).toBe('b-before');
    expect(await readBackup(env.KV, { shopId: '68765432101' }, 'sync1', 'a.liquid')).toBe('after');
    expect(await readBackup(env.KV, shop, 'sync1', 'missing.liquid')).toBeNull();
  });
});
