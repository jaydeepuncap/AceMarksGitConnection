import { useEffect, useState } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { api } from '../lib/api-client';
import { formatDate } from '../lib/format';
import type { GithubConnectionResponse } from '../lib/types';
import { Banner, Paragraph } from './ui';

/** Days before the GitHub key's expiry date from which every page warns. */
export const TOKEN_WARNING_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
/** One request per minute at most, however many pages are opened. */
const CACHE_MS = 60_000;

let cache: { at: number; promise: Promise<GithubConnectionResponse | null> } | null = null;
const listeners = new Set<(value: GithubConnectionResponse | null) => void>();

function loadConnection(): Promise<GithubConnectionResponse | null> {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    // A failed check shows no banner: the page's own error handling covers a broken connection.
    cache = { at: Date.now(), promise: Promise.resolve().then(() => api.github.connection()).catch(() => null) };
  }
  return cache.promise;
}

/** Called after GitHub is connected again or disconnected, so the banner updates at once. */
export function githubConnectionChanged(value: GithubConnectionResponse | null): void {
  cache = { at: Date.now(), promise: Promise.resolve(value) };
  for (const listener of listeners) listener(value);
}

/** Whether and how to warn about the GitHub key's expiry; null: no warning. */
export function tokenExpiryWarning(
  expiresAt: string | null | undefined,
  now = Date.now(),
): { expired: boolean; daysLeft: number; date: string } | null {
  if (!expiresAt) return null;
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at)) return null;
  const daysLeft = Math.ceil((at - now) / DAY_MS);
  if (at > now && daysLeft > TOKEN_WARNING_DAYS) return null;
  return { expired: at <= now, daysLeft: Math.max(0, daysLeft), date: expiresAt };
}

function Inner() {
  const navigate = useNavigate();
  const [connection, setConnection] = useState<GithubConnectionResponse | null>(null);
  useEffect(() => {
    let active = true;
    void loadConnection().then((value) => {
      if (active) setConnection(value);
    });
    const listener = (value: GithubConnectionResponse | null) => setConnection(value);
    listeners.add(listener);
    return () => {
      active = false;
      listeners.delete(listener);
    };
  }, []);

  const warning = connection?.connected ? tokenExpiryWarning(connection.connection?.tokenExpiresAt) : null;
  if (!warning) return null;
  const actions = [{ label: 'Open Settings', onClick: () => navigate('/settings') }];
  if (warning.expired) {
    return (
      <Banner tone="critical" heading="The GitHub key has expired" secondaryActions={actions}>
        <Paragraph>
          {`The key Theme Sync uses to read GitHub expired on ${formatDate(warning.date)}, so commits cannot be listed or synced. Create a new fine-grained token in GitHub and paste it in Settings → GitHub connection. Mappings and sync history are kept.`}
        </Paragraph>
      </Banner>
    );
  }
  return (
    <Banner tone="warning" heading={`The GitHub key expires in ${warning.daysLeft} day${warning.daysLeft === 1 ? '' : 's'}`} secondaryActions={actions}>
      <Paragraph>
        {`The key Theme Sync uses to read GitHub expires on ${formatDate(warning.date)}. After that, commits cannot be listed or synced until a new key is added. Create a new fine-grained token in GitHub (same repository, "Contents: Read-only") and paste it in Settings → GitHub connection before then.`}
      </Paragraph>
    </Banner>
  );
}

/**
 * Shown on every page from 14 days before the GitHub key (token) expires, and in red once it has
 * expired. GitHub reports the date in the `github-authentication-token-expiration` header, which the
 * app saves when the key is connected or checked.
 */
export function TokenExpiryBanner() {
  return useInRouterContext() ? <Inner /> : null;
}
