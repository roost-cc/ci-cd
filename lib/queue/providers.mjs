// The VM providers that the queue's config can name in `provider.kind`. Each
// kind maps to a function that imports the module implementing it. The module
// exports `createProvider(settingsPath)`, which reads and checks the provider's
// settings file and resolves to a Provider (provider.mjs).
import { fail } from '../runner-error.mjs';

/**
 * @typedef {{ createProvider: (settingsPath: string) => Promise<import('./provider.mjs').Provider> }} ProviderModule
 */

/** @type {Record<string, () => Promise<ProviderModule>>} */
export const PROVIDERS = {};

/**
 * The provider that the config's `provider` names. Fails on a kind that no
 * module implements, and names the known kinds.
 * @param {{ kind: string, settings: string }} provider
 * @returns {Promise<import('./provider.mjs').Provider>}
 */
export async function loadProvider({ kind, settings }) {
  if (!Object.hasOwn(PROVIDERS, kind)) {
    const known = Object.keys(PROVIDERS).sort();
    fail(`unknown provider.kind '${kind}'; known kinds: ${known.length > 0 ? known.join(', ') : '(none)'}`);
  }
  const implementation = await PROVIDERS[kind]();
  return implementation.createProvider(settings);
}
