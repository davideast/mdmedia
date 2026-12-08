/**
 * Client-side Firestore listeners for an open Studio prototype tab.
 *
 * Kept in a dedicated modular `.ts` file so queries are directly visible to
 * `pyric firestore indexes generate`.
 *
 * Read-only: every write goes through `/api/v1/prototypes/[id]/*` using the
 * Admin SDK (`firestore.modules.rules` denies all client writes).
 */

import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '../firebase';
import { retryDeniedListener } from '../retry-denied-listener';
import type { PrototypeStateEntry } from './state';
import type { ObservedRpcCallDoc } from './studio-rpc-tab-agent';

export function subscribePendingPrototypeRpcCalls(
  prototypeId: string,
  ownerUid: string,
  onCalls: (calls: readonly ObservedRpcCallDoc[]) => void,
): () => void {
  return retryDeniedListener(
    (onError) => {
      const q = query(
        collection(db(), 'prototypes', prototypeId, 'rpcCalls'),
        where('ownerUid', '==', ownerUid),
        where('status', '==', 'pending'),
      );
      return onSnapshot(
        q,
        (snapshot) => {
          const calls: ObservedRpcCallDoc[] = snapshot.docs.map((doc) => {
            const data = doc.data() as Record<string, unknown>;
            const rawStatus = data.status;
            const status =
              rawStatus === 'pending' ||
              rawStatus === 'claimed' ||
              rawStatus === 'completed' ||
              rawStatus === 'error' ||
              rawStatus === 'expired'
                ? rawStatus
                : 'error';
            const rawParams = data.params;
            const params =
              rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
                ? (rawParams as Record<string, unknown>)
                : {};
            return {
              id: doc.id,
              method: typeof data.method === 'string' ? data.method : '',
              params,
              status,
              createdAt: typeof data.createdAt === 'number' ? data.createdAt : 0,
              expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : 0,
            };
          });
          onCalls(calls);
        },
        onError,
      );
    },
    () => {},
    { retries: 4, delayMs: 400 },
  );
}

export function subscribePrototypeStateEntries(
  prototypeId: string,
  ownerUid: string,
  onEntries: (entries: readonly PrototypeStateEntry[]) => void,
): () => void {
  return retryDeniedListener(
    (onError) => {
      const q = query(
        collection(db(), 'prototypes', prototypeId, 'state'),
        where('ownerUid', '==', ownerUid),
      );
      return onSnapshot(
        q,
        (snapshot) => {
          const entries: PrototypeStateEntry[] = [];
          for (const doc of snapshot.docs) {
            const data = doc.data() as Record<string, unknown>;
            if (typeof data.valueJson !== 'string') continue;
            let parsedValue: unknown;
            try {
              parsedValue = JSON.parse(data.valueJson);
            } catch {
              continue;
            }
            entries.push({
              key: typeof data.key === 'string' && data.key ? data.key : doc.id,
              value: parsedValue,
              version: typeof data.version === 'number' ? data.version : 1,
              updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
              updatedBy: data.updatedBy === 'prototype' ? 'prototype' : 'api',
            });
          }
          onEntries(entries);
        },
        onError,
      );
    },
    () => {},
    { retries: 4, delayMs: 400 },
  );
}
