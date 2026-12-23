// Self-service account deletion (bd med-d5t.8). Zero-knowledge means the server
// can wipe the account but can never hand the data back, so the dialog links to
// Backup & import FIRST, then the irreversible delete is gated on a FRESH passkey
// assertion — a stolen session cookie alone must not be able to delete a vault.
//
// The server side lives in internal/cloudserver/account.go; the re-auth ceremony
// (POST /api/account/reauth → DELETE /api/account with the assertion) is verified
// there, not merely on the client.

import { getAssertion } from './passkey-get.js';
import { diagHttp } from './passkey-diag.js';
import { withMaterializationStopped } from './materialize-gate.js';
import { SCRATCH_DB } from './scratch-write.js';

// reauthAndDelete runs the fresh-passkey ceremony and deletes the account.
// Throws on any failure with a message suitable to show the user; resolves only
// once the server has confirmed the delete (204).
export async function reauthAndDelete() {
  const beginRes = diagHttp('account/reauth', await fetch('/api/account/reauth', { method: 'POST' }));
  if (!beginRes.ok) throw new Error('Could not start passkey verification.');
  const { publicKey } = await beginRes.json();

  const requestOptions = PublicKeyCredential.parseRequestOptionsFromJSON(publicKey);
  let assertion;
  try {
    assertion = await getAssertion({ ...requestOptions, userVerification: 'required' });
  } catch (e) {
    // User dismissed the prompt, or no matching authenticator.
    throw new Error('Passkey verification was cancelled.');
  }
  if (!assertion) throw new Error('Passkey verification failed.');

  const delRes = diagHttp('account/delete', await fetch('/api/account', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(assertion.toJSON()),
  }));
  if (delRes.status !== 204) {
    if (delRes.status === 403) throw new Error('That passkey did not verify. Try again.');
    throw new Error('The account could not be deleted. Please try again.');
  }
}

function deleteDbVerified(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error || new Error('Could not erase this device’s local copy.'));
    req.onblocked = () => reject(new Error('Close other open tabs of this app and try again.'));
  });
}

// clearLocalVault wipes this device's local mirror + warm-unlock cache so the
// app can't try to reopen an account that no longer exists. The delete flow
// runs it both before AND after the server delete (see settings.js); it must
// stay idempotent. Contract: the IndexedDB deletions are VERIFIED — this
// resolves only after the browser confirms both databases are gone
// (`medtracker-cloud`, the encrypted mirror + LDK material, and Dexie's
// `MedTrackerDB`, the shared frontend's plaintext health caches), and THROWS a
// recoverable error if a delete fails or is blocked by another open tab, so
// the caller can surface an honest "local copy not erased" message instead of
// navigating away. The push unsubscribe, service-worker unregister, and caches
// cleanup are best-effort: their failures never block or fail the wipe.
export async function clearLocalVault() {
  // Browser-side unsubscribe only: the server rows were already cascaded away
  // by DELETE /api/account, and push.js's unsubscribe() is server-first — its
  // DELETE /api/push/subscriptions would 401 (session gone) and throw before
  // ever reaching the browser subscription. Must run before the SW unregister
  // below, which makes the registration (and its subscription) unreachable.
  try {
    const push = await import('./push.js');
    const sub = await push.getSubscription();
    if (sub) await sub.unsubscribe();
  } catch { /* best-effort */ }
  try {
    const reg = await navigator.serviceWorker?.getRegistration('/');
    if (reg) await reg.unregister();
  } catch { /* best-effort */ }
  if (typeof indexedDB !== 'undefined' && indexedDB.deleteDatabase) {
    // Dexie holds a long-lived MedTrackerDB handle; its default versionchange
    // handler closes it, but close explicitly so our own tab can't block us.
    try { window.MedTrackerDB?.db?.close?.(); } catch { /* best-effort */ }
    // No dose writer mid-flight: one that read the records before the delete
    // would re-create the database with its intakes (bd med-o7zq.41).
    await withMaterializationStopped(async () => {
      await deleteDbVerified('medtracker-cloud');
      await deleteDbVerified('MedTrackerDB');
    });
    // Holds no data, so it never refuses the erase: a delete blocked by a page
    // that is just writing it runs when that page is done.
    await new Promise((resolve) => {
      const req = indexedDB.deleteDatabase(SCRATCH_DB);
      req.onsuccess = req.onerror = req.onblocked = resolve;
    });
  }
  try {
    if (typeof caches !== 'undefined' && caches.keys) {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
    }
  } catch { /* best-effort */ }
}

// The word the user types to confirm (D1, case-insensitive). Deliberately not
// the subdomain — a friend may not know it offhand, and a fixed word is clearer.
export const DELETE_CONFIRM_PHRASE = 'DELETE';

// baseDomainURL strips the account's own subdomain label so we can send the user
// somewhere that still exists after their subdomain is gone.
export function baseDomainURL(loc = (typeof location !== 'undefined' ? location : null)) {
  if (!loc) return '/';
  const parts = loc.hostname.split('.');
  const base = parts.length > 1 ? parts.slice(1).join('.') : loc.hostname;
  return `${loc.protocol}//${base}${loc.port ? ':' + loc.port : ''}/`;
}
