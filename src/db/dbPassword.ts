import { getSecretContext } from '../config/settings/secrets.js';
import type { ConnectionProfile } from './provider.js';

/**
 * Database passwords live in VS Code SecretStorage, never in settings. A
 * profile names its key with `secretKey`; without one the key is derived from
 * the profile's id, so a password can be set without inventing a key.
 *
 * Nothing read this before #364: `secretKey` was documented but never looked
 * up, and every connection went out with no password.
 */
export function dbPasswordKey(profile: Pick<ConnectionProfile, 'id' | 'secretKey'>): string {
  const derived = `sidecar.dbPassword.${profile.id}`;
  const named = profile.secretKey;
  if (!named) return derived;
  // SecretStorage is shared by everything SideCar stores, and its own secrets
  // (the API keys, the Hugging Face token) are all named `sidecar.*`. A
  // profile may pick any other name, but not one of those, or connecting
  // would send that secret to the database host as the password.
  if (named.startsWith('sidecar.') && !named.startsWith('sidecar.dbPassword.')) return derived;
  return named;
}

/** The stored password for a profile, or undefined when none is stored. */
export async function getDbPassword(profile: Pick<ConnectionProfile, 'id' | 'secretKey'>): Promise<string | undefined> {
  const ctx = getSecretContext();
  if (!ctx) return undefined;
  return (await ctx.secrets.get(dbPasswordKey(profile))) || undefined;
}

export async function setDbPassword(
  profile: Pick<ConnectionProfile, 'id' | 'secretKey'>,
  value: string,
): Promise<void> {
  const ctx = getSecretContext();
  if (!ctx) throw new Error('SecretStorage not initialized');
  await ctx.secrets.store(dbPasswordKey(profile), value);
}

export async function clearDbPassword(profile: Pick<ConnectionProfile, 'id' | 'secretKey'>): Promise<void> {
  const ctx = getSecretContext();
  if (!ctx) throw new Error('SecretStorage not initialized');
  await ctx.secrets.delete(dbPasswordKey(profile));
}

/** Network dialects take a password; file dialects don't. */
export function takesPassword(profile: Pick<ConnectionProfile, 'dialect'>): boolean {
  return profile.dialect === 'postgres' || profile.dialect === 'mysql';
}
