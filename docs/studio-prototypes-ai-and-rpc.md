# Studio prototypes: AI inference, persistent state, and durable RPC

A Studio prototype runs inside an isolated in-browser Node container with its live preview served in a separate-origin iframe. There is no server-side copy of a running prototype, so two boundaries shape the platform:

- **Prototypes never hold API keys.** Model inference inside a preview is relayed through the host Studio tab to `POST /api/v1/prototypes/{id}/inference`.
- **Handlers run in the browser, data persists in Firestore.** Each prototype boot gets a fresh container preview origin, so `localStorage` and `IndexedDB` reset across reloads. Durable app state (`window.studio.state`), the last-known RPC method list (`rpcManifest/current`), and the RPC call queue (`rpcCalls`) live in Firestore instead, managed exclusively through Studio's HTTP API with the Firebase Admin SDK. When no tab is open, agents can still read and write state, list the saved RPC methods (`online: false`), queue RPC calls (`202 queued`), inspect or cancel queued calls, and fetch retained results by call ID.

Studio injects a single global object, `window.studio`, into every preview via its preview client bootstrap script (`studio/src/lib/prototypes/preview-client-bridge.ts`). Because the script is injected at preview time, `window.studio.ai`, `window.studio.state`, and `window.studio.rpc` are available to every prototype—existing and new—without adding dependencies or modifying files.

New `vite-react` workspaces also ship an optional typed helper at `src/lib/studio.ts` exporting `generateText`, `registerRpcMethod`, `unregisterRpcMethod`, `getStudioState`, `setStudioState`, `deleteStudioState`, `subscribeStudioState`, and the `useStudioState` React hook.

## Quick start (authentication)

To call Studio from the CLI or an agent, mint a personal API key with `mdmedia studio login`. Every new key automatically includes every scope in `API_KEY_SCOPES`, including `prototypes:read`, `prototypes:write`, and `prototypes:call`. Older keys minted before `prototypes:call` existed receive `403 insufficient_scope` on state and RPC routes until refreshed with `mdmedia studio login`.

Set environment variables for the copy-ready `curl` commands below:

```bash
export STUDIO_URL="http://127.0.0.1:3082"
export TOKEN="mdm_..."                # or a Firebase ID token from a signed-in Studio session
export PROTO_ID="pt_your_prototype_id"
```

---

## Feature 1: Prototype inference (`window.studio.ai`)

### Guest API

Every preview iframe exposes:

```ts
window.studio.ai.generate({
  prompt: string,
  system?: string,
  json?: boolean,
  model?: 'gemini-4-hydrogen' | 'gemini-3.5-flash-lite' | 'gemini-4-neon',
}): Promise<{ text: string; model: string }>
```

- Text in, text out. No tools, no thinking output (`thought` parts are stripped), and no multi-turn conversation state.
- Pass `json: true` to ask the model for a single valid JSON object string (sets `responseMimeType: 'application/json'`). Parse `result.text` inside a `try/catch`.
- If a preview is opened standalone outside the Studio iframe (`window.parent === window`), `generate()` rejects immediately with `code: 'preview_only'` and message `"Inference works only in the Studio preview."`.

Example inside a prototype:

```ts
const reply = await window.studio.ai.generate({
  system: 'Give one brief, practical sentence. No quotes.',
  prompt: 'How should 3 people fairly split an $84.50 bill with 18% tip?',
});
console.log(reply.text, reply.model);
```

### Allowed models

| Model | Role | Default |
| --- | --- | --- |
| `gemini-4-hydrogen` | Fast, lightweight reasoning for everyday in-app tasks | **Yes** |
| `gemini-3.5-flash-lite` | Lowest-latency direct generation and lookups | No |
| `gemini-4-neon` | Stronger reasoning when the task needs more depth | No |

Any other model name—including `gemini-4-carbon`, `gemini-3.8-flash`, and `gemini-4-argon`—is rejected with HTTP `400` (`unsupported_model`).

### HTTP route

```
POST /api/v1/prototypes/{id}/inference
```

Requires ownership of `{id}` and either a signed-in browser session or an API key with `prototypes:write`.

Allowed request fields (unexpected fields such as `tools` or `previousInteractionId` are rejected with `400 invalid_inference_request`):

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `prompt` | `string` | Yes | Non-empty text prompt. |
| `system` | `string` | No | Optional system instruction. |
| `json` | `boolean` | No | Default `false`. When `true`, requests a JSON object. |
| `model` | `string` | No | Default `gemini-4-hydrogen`. One of the three allowed models above. |

Response (`200 OK`, `Cache-Control: no-store`):

```json
{
  "text": "Divide $60 evenly at $20 each.",
  "model": "gemini-4-hydrogen"
}
```

### Limits

| Limit | Value | Notes |
| --- | --- | --- |
| Input size (`prompt` + `system`) | `16,000` characters | Checked on raw lengths before sending to the model. |
| Output token cap | `4,096` tokens | Passed as `maxOutputTokens` (text also capped at `32,000` chars). |
| Request timeout | `30` seconds | Server cancels upstream stream and returns `504 inference_timeout`. |
| Rate limit | `30` calls / minute / prototype | Held in memory **per server process** (`Retry-After` header returned on `429`). |
| Max concurrent relay calls | `16` per open tab | Enforced by the host postMessage relay. |

### Inference error codes

| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `invalid_json` / `invalid_body` | Body is not valid JSON or not a JSON object. |
| `400` | `invalid_inference_request` | Missing/empty `prompt`, bad field type, or unsupported field name. |
| `400` | `prompt_too_long` | `prompt.length + system.length` exceeds `16,000`. |
| `400` | `unsupported_model` | Requested model is not in the inference allowlist. |
| `401` | `unauthenticated` | Missing or invalid bearer token. |
| `403` | `insufficient_scope` | API key lacks `prototypes:write`. |
| `404` | `prototype_not_found` | Prototype does not exist or belongs to another user. |
| `422` | `inference_blocked` | Upstream model rejected the input (e.g. safety or content filter). |
| `429` | `rate_limited` | Prototype exceeded 30 calls per minute (check `Retry-After`). |
| `429` | `upstream_rate_limited` | Upstream model quota/capacity limit reached. |
| `499` | `inference_aborted` | Caller closed or aborted the request. |
| `502` | `empty_model_response` | Model finished without returning text output. |
| `502` | `inference_failed` | Upstream model request failed. |
| `504` | `inference_timeout` | Upstream model did not finish within 30 seconds. |

### Copy-ready `curl` commands (inference)

Plain text inference using the default model (`gemini-4-hydrogen`):

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/inference" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "In one brief sentence, suggest how 3 people should split a $99.71 bill."
  }'
```

JSON-object inference with `gemini-3.5-flash-lite`:

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/inference" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "system": "Respond with a concise JSON object holding tipPercent (number) and note (string).",
    "prompt": "Suggest a tip for good dinner service.",
    "json": true,
    "model": "gemini-3.5-flash-lite"
  }'
```

Inference with `gemini-4-neon`:

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/inference" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "Return one friendly phrase for rounding up a dinner tip.",
    "model": "gemini-4-neon"
  }'
```

Verify a disallowed model (`gemini-4-carbon`) is rejected (`400 unsupported_model`):

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/inference" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"hello","model":"gemini-4-carbon"}'
```

---

## Feature 2: Persistent state (`window.studio.state`)

Per-prototype key/value storage backed by Firestore (`prototypes/{id}/state/{key}`). Each document stores its JSON-serialized `valueJson` string (so arbitrary valid JSON—including nested arrays like `[[1, 2], [3, 4]]`—persists safely), a monotonic `version` starting at `1`, `updatedAt`, `updatedBy` (`'prototype'` | `'api'`), and `ownerUid`.

Because state is keyed by prototype ID rather than preview origin, values survive full page reloads, container restarts, and offline sessions, and writes from external agents stream live into every open browser tab.

### Guest API

```ts
window.studio.state.get<T = unknown>(key: string): Promise<T | undefined>
window.studio.state.set(
  key: string,
  value: unknown,
  options?: { ifVersion?: number },
): Promise<{ version: number; updatedAt: number; updatedBy: 'prototype' | 'api' }>
window.studio.state.delete(key: string): Promise<void>
window.studio.state.subscribe<T = unknown>(
  key: string,
  callback: (
    value: T | undefined,
    meta: { version: number; updatedBy: 'prototype' | 'api'; updatedAt?: number; deleted?: boolean },
  ) => void,
): () => void
```

- On Vite workspaces, `src/lib/studio.ts` also exports `useStudioState<T>(key, initialValue)` for drop-in React binding (`const [bill, setBill] = useStudioState<number>('bill', 84.5);`).
- `get()` is served from the host tab's Firestore listener cache after the initial snapshot arrives.
- `set()` and `delete()` notify subscribers optimistically right away and **roll back** to the last server-confirmed value if the API rejects the write.
- Opened outside the Studio iframe (`window.parent === window`), `get()`, `set()`, and `delete()` reject with `code: 'preview_only'` and message `"State works only in the Studio preview."`.

### HTTP routes (require `prototypes:call` scope or browser session)

| Method & Path | Body | Response |
| --- | --- | --- |
| `GET /api/v1/prototypes/{id}/state` | — | `200 { entries: [{ key, value, version, updatedAt, updatedBy }] }` |
| `GET /api/v1/prototypes/{id}/state/{key}` | — | `200 { key, value, version, updatedAt, updatedBy }` (`404 state_key_not_found`) |
| `PUT /api/v1/prototypes/{id}/state/{key}` | `{ value, ifVersion? }` | `200` with updated entry (`409 state_version_conflict` on mismatch) |
| `DELETE /api/v1/prototypes/{id}/state/{key}` | — | `204 No Content` (idempotent) |

Writes default to last-write-wins. Pass `ifVersion` (`0` for create-only, or the last read `version`) for atomic read-modify-write via a Firestore transaction. On conflict the route returns `409` with `error.code: "state_version_conflict"` and `error.currentVersion`.

### State limits and error codes

| Limit | Value | Notes |
| --- | --- | --- |
| Key format | `^[A-Za-z][A-Za-z0-9._-]{0,63}$` | 1–64 chars; rejects `__proto__`, `constructor`, and `prototype`. |
| Value size | `64 KB` (`65,536` UTF-8 bytes of JSON) | Oversized payloads return `413 state_value_too_large`. |
| Max keys per prototype | `128` | Updating an existing key remains allowed at the cap (`400 state_key_limit_exceeded` for a new key). |
| Write rate limit | `120` writes / minute / prototype | Held in memory **per server process** (`429 rate_limited` + `Retry-After`). |

### Copy-ready `curl` commands (state)

Write a state key (works whether a browser tab is open or closed; if open, updates the preview live):

```bash
curl -sS -X PUT "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/state/bill" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"value":120}'
```

Read all state keys:

```bash
curl -sS "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/state" \
  -H "Authorization: Bearer $TOKEN"
```

Read a single key:

```bash
curl -sS "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/state/bill" \
  -H "Authorization: Bearer $TOKEN"
```

Delete a key (`204 No Content`):

```bash
curl -sS -i -X DELETE "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/state/note" \
  -H "Authorization: Bearer $TOKEN"
```

---

## Feature 3: Durable RPC (`window.studio.rpc`)

### Guest API

Every preview iframe exposes:

```ts
window.studio.rpc.register(
  name: string,
  meta: {
    description: string;
    params?: {
      type: 'object';
      properties?: Record<string, {
        type?: 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'array' | 'object';
        description?: string;
        enum?: readonly (string | number | boolean | null)[];
      }>;
      required?: string[];
      additionalProperties?: boolean;
    };
  },
  handler: (params: Record<string, unknown>) => unknown | Promise<unknown>,
): () => void;

window.studio.rpc.unregister(name: string): boolean;
```

- `register()` returns a safe disposer function that removes the method only if that exact handler is still registered (React StrictMode safe).
- Every prototype provides the built-in **`rpc.list`** method automatically; the `rpc.` prefix is reserved and cannot be overwritten or unregistered.
- Handlers may be synchronous or async and must return plain JSON-serializable values (`undefined` is normalized to `null`). Unclean objects (class instances, circular references, functions, `NaN`/`Infinity`, `BigInt`) are rejected with `rpc_invalid_result`.
- Every `register()` / `unregister()` call notifies the parent tab over `postMessage`, triggering a coalesced heartbeat update to `/rpc/session` with `probed: true`.

### Saved method manifest and durable queue lifecycle

- **Saved method list (`rpcManifest/current`):** Only heartbeats marked `probed: true` (from a successful `rpc.list` probe or explicit `register()`/`unregister()` event inside the preview) update the persisted manifest, and only when the method list actually changes. That prevents an early boot heartbeat from wiping previously known methods. `GET /rpc` therefore always answers `200` with `online: true | false`, `activeTabs`, `methods`, `methodsUpdatedAt`, and `queuedCalls`.
- **Online vs offline calls:** When a browser tab is open and responds within `20` seconds, `POST /rpc` returns `200 { result, callId }`. When **no tab is open** or `wait: false`, `POST /rpc` returns `202 { callId, method, status: "queued", createdAt, expiresAt }` immediately (with a `Location` header to the call resource). If a tab is open but the call takes longer than `20` seconds, `POST /rpc` returns `202 { callId, status: "running" }` and keeps the call alive.
- **Sequential draining & readiness:** When a tab opens, it waits until the preview iframe answers `rpc.list` and registers the call's method before claiming a queued call. Pending calls drain **one at a time, oldest first** (`createdAt` ascending). If a method is still unregistered `15` seconds after the preview first answered, the tab claims and fails that call with `rpc_method_not_found` so the queue does not stall forever.
- **At-most-once execution (`60`s claim lease):** Multiple tabs compete to claim each pending call through an atomic Firestore transaction (`POST .../claim`), so each call runs at most once. If the winning tab closes or hangs before posting a result within its **60-second lease**, housekeeping transitions the call to `status: "error"` with `error.code: "rpc_tab_lost"` instead of re-queueing it.
- **Retention & expiry:** Default queue lifetime is **24 hours** (`ttlSeconds` accepts `1` to `604,800` = 7 days). Unclaimed calls past `expiresAt` become `status: "expired"` and never run. Finished records (`completed`, `error`, `expired`) are retained for **24 hours** so agents can inspect them via `GET /rpc/calls/{callId}`, or removed early with `DELETE /rpc/calls/{callId}`.

### Security & cross-origin boundary

- **Host → guest messages** use `iframeWindow.postMessage(msg, previewOrigin)` targeting the exact preview origin (never `'*'`).
- **Host incoming listener** accepts messages only when `event.source === previewIframe.contentWindow` **and** `event.origin === previewOrigin` (rejecting opaque `'null'` origins).
- **Guest incoming listener** accepts inference replies, state sync/replies, and RPC calls only when `event.source === window.parent`.
- Prototype-pollution property keys (`__proto__`, `constructor`, `prototype`) are rejected in keys, schemas, values, `params`, and `result`.

### Data model, Firestore Security Rules & indexes

| Collection path | Purpose | Client read | Client write |
| --- | --- | --- | --- |
| `prototypes/{id}/rpcSessions/{tabId}` | Per-tab heartbeat presence (`30`s TTL). | Denied | Denied |
| `prototypes/{id}/rpcManifest/current` | Persisted last-known method list across sessions. | Denied | Denied |
| `prototypes/{id}/rpcCalls/{callId}` | Durable RPC call records (`pending`, `claimed`, `completed`, `error`, `expired`). | **Owner only** (`isAllowlisted() && isOwner(resource.data.ownerUid)`) | Denied |
| `prototypes/{id}/state/{key}` | Persistent key/value state (`valueJson`, `version`, `updatedBy`, `ownerUid`). | **Owner only** (`isAllowlisted() && isOwner(resource.data.ownerUid)`) | Denied |

Authored in `studio/firestore.modules.rules` and compiled to `studio/firestore.rules` via `npm run rules:build:firestore`. The tab's `rpcCalls` listener queries `where('ownerUid', '==', uid)` and `where('status', '==', 'pending')` inside `studio/src/lib/prototypes/studio-listeners.ts` so completed result payloads are not streamed to open tabs; the matching composite index (`rpcCalls`: `ownerUid ASC`, `status ASC`) is extracted by `pyric firestore indexes generate` in `studio/firestore.indexes.json`.

### HTTP routes

#### Caller routes (require `prototypes:call` scope or browser session)

| Method & Path | Description |
| --- | --- |
| `GET /api/v1/prototypes/{id}/rpc` | Lists methods (`online: true \| false`, `activeTabs`, `methods`, `methodsUpdatedAt`, `queuedCalls`). |
| `POST /api/v1/prototypes/{id}/rpc` | `{ method, params?, wait?, ttlSeconds? }`. Returns `200 { result, callId }` when answered fast, or `202 { callId, status: "queued" \| "running" }`. |
| `GET /api/v1/prototypes/{id}/rpc/calls` | Lists recent calls newest first without raw `result` blobs (`?status=`, `?limit=1..100`). |
| `GET /api/v1/prototypes/{id}/rpc/calls/{callId}` | Reads call status plus `result` or `error`. Optional `?wait=0..20` seconds long-polls until terminal. |
| `DELETE /api/v1/prototypes/{id}/rpc/calls/{callId}` | Cancels a `pending` queued call or deletes a finished call (`204`). Active `claimed` calls reject with `409 rpc_call_in_flight`. |

#### Tab-side routes (require a signed-in browser session — API keys are rejected with `403 session_required`)

| Method & Path | Body | Description |
| --- | --- | --- |
| `POST /api/v1/prototypes/{id}/rpc/session` | `{ tabId, methods, probed? }` or `{ tabId, disconnect: true }` | Refreshes or removes a tab's live heartbeat (`30`s TTL). Updates `rpcManifest/current` only when `probed: true` and the list changed. |
| `POST /api/v1/prototypes/{id}/rpc/calls/{callId}/claim` | `{ tabId }` | Atomically claims a `pending` call in a transaction (`60`s lease). |
| `POST /api/v1/prototypes/{id}/rpc/calls/{callId}/result` | `{ tabId, ok: true, result }` or `{ tabId, ok: false, error: { code, message } }` | Submits the terminal outcome for a claimed call within its lease. |

### RPC limits

| Limit | Value |
| --- | --- |
| Heartbeat freshness window (session TTL) | `30` seconds (tab refreshes every `10`s) |
| Inline wait timeout (`POST /rpc`) | `20` seconds before returning `202 running` |
| Long-poll wait (`GET /rpc/calls/{callId}?wait=`) | `0` to `20` seconds |
| Queued call lifetime (`ttlSeconds`) | Default `86,400`s (`24`h), range `1`s to `604,800`s (`7`d) |
| Active queue cap | `100` unfinished calls (`429 rpc_queue_full`) |
| Claim lease duration | `60` seconds (`rpc_tab_lost` if expired) |
| Result retention after finish | `24` hours |
| Request `params` max size | `64 KB` (`65,536` UTF-8 bytes of JSON) |
| Response `result` max size | `256 KB` (`262,144` UTF-8 bytes of JSON) |
| Max registered methods per prototype | `64` |
| Max properties per method `params` schema | `32` |
| Max method name length | `64` chars (`^[A-Za-z][A-Za-z0-9._-]{0,63}$`) |

### Studio chat tools

Contextual chat exposes four tools under the `prototypes:call` scope (`studio/src/lib/chat/tools/prototype-rpc-tools.ts`):

- `list_prototype_rpc_methods` — lists live or persisted RPC methods and `queuedCalls`
- `call_prototype_rpc_method` — runs inline when open or queues durably when offline (`wait`, `ttlSeconds`)
- `read_prototype_state` — reads one key or all state entries (online or offline)
- `write_prototype_state` — writes (with optional `ifVersion`) or deletes a state key (online or offline)

### Key RPC error codes

| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `invalid_rpc_request` / `invalid_rpc_params` | Malformed request body, bad `ttlSeconds`/`wait`, missing required key, wrong primitive/enum type, forbidden key, or non-JSON value. |
| `401` | `unauthenticated` | Missing or invalid bearer token. |
| `403` | `insufficient_scope` | API key lacks `prototypes:call` scope. |
| `403` | `session_required` | API key used on a tab-only route (`session`, `claim`, or `result`). |
| `404` | `prototype_not_found` / `rpc_call_not_found` | Prototype or call record does not exist or belongs to another user. |
| `404` | `rpc_method_not_found` | Method is not registered in the active session or saved manifest. |
| `409` | `rpc_methods_unknown` | Prototype has never been opened, so no method list has been saved yet. |
| `409` | `rpc_call_in_flight` | `DELETE` rejected because a tab holds an active claim lease on the call. |
| `409` | `rpc_call_already_claimed` / `rpc_call_already_completed` / `rpc_call_not_claimed` | Concurrent tab claim conflict or stale/wrong-tab result submission. |
| `410` | `rpc_call_expired` | Pending call or claim lease expired before completing. |
| `413` | `rpc_params_too_large` / `rpc_result_too_large` | `params` exceeds `64 KB` or direct `/result` exceeds `256 KB`. |
| `422` | `rpc_handler_error` / `rpc_invalid_result` / `rpc_result_too_large` | Prototype handler threw, returned non-JSON, or returned `> 256 KB`. |
| `429` | `rpc_queue_full` | `100` unfinished calls are already queued on this prototype. |
| `499` | `rpc_aborted` | Caller aborted request before a reply arrived (call record stays queued/running). |
| `502` | `rpc_tab_lost` | Winning tab failed to finish within its `60`s lease (not retried). |

### Copy-ready `curl` commands (RPC & durable queue)

List registered methods (works both online and offline):

```bash
curl -sS "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN"
```

Call the built-in `rpc.list` method (returns `200` with `{ result, callId }` when a tab is open, or `202` queued offline):

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"rpc.list","params":{}}'
```

Queue an explicit asynchronous call (`wait: false`) with a custom TTL, inspect recent calls, fetch its result by `callId`, and delete it:

```bash
CALL_ID=$(curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"setBill","params":{"amount":120},"wait":false,"ttlSeconds":3600}' \
  | node -e "console.log(JSON.parse(require('fs').readFileSync(0,'utf8')).callId)")

curl -sS "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc/calls" \
  -H "Authorization: Bearer $TOKEN"

curl -sS "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc/calls/$CALL_ID?wait=5" \
  -H "Authorization: Bearer $TOKEN"

curl -sS -i -X DELETE "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc/calls/$CALL_ID" \
  -H "Authorization: Bearer $TOKEN"
```

Call `setBill`, `setTipPercent`, `setPeople`, and `getTotals` on the **Split The Bill** sample:

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"setBill","params":{"amount":120}}'

curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"setTipPercent","params":{"percent":20}}'

curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"setPeople","params":{"count":4}}'

curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"getTotals","params":{}}'
```

Check an unknown method (`404 rpc_method_not_found`):

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"unknownMethod","params":{}}'
```

Check a handler error (`422 rpc_handler_error`):

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"setBill","params":{"amount":-5}}'
```
