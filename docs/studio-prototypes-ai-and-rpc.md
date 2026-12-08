# Studio prototypes: AI inference and RPC

A Studio prototype runs inside an isolated in-browser Node container with its live preview served in a separate-origin iframe. There is no server-side copy of a running prototype, so two rules follow:

- **Prototypes never hold API keys.** Model inference inside a preview is relayed through the host Studio tab to `POST /api/v1/prototypes/{id}/inference`.
- **RPC requires a live open tab.** An external agent can list and call methods on a prototype only while a signed-in Studio browser tab has that prototype open. When the tab closes (or stops sending heartbeats for 30 seconds), RPC routes answer `409 prototype_offline`.

Studio injects a single global object, `window.studio`, into every preview via its preview client bootstrap script (`studio/src/lib/prototypes/preview-client-bridge.ts`). Because the script is injected at preview time, both `window.studio.ai` and `window.studio.rpc` are available to every prototype—existing and new—without adding dependencies or modifying files.

## Quick start (authentication)

To call Studio from the CLI or an agent, mint a personal API key with `mdmedia studio login`. Every new key automatically includes every scope in `API_KEY_SCOPES`, including `prototypes:read`, `prototypes:write`, and `prototypes:call`. Existing keys minted before `prototypes:call` existed receive `403 insufficient_scope` on RPC routes until refreshed with `mdmedia studio login`.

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

New `vite-react` workspaces also include an optional typed wrapper at `src/lib/studio.ts` (`generateText`, `registerRpcMethod`, `unregisterRpcMethod`). Prototypes do not need to import it—the injected `window.studio` global works directly in both `vite-react` and `node-sqlite` previews.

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

## Feature 2: Prototype RPC (`window.studio.rpc`)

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
- Every `register()` / `unregister()` call notifies the parent tab over `postMessage`, triggering a coalesced heartbeat update to `/rpc/session`.

Example inside a prototype:

```ts
useEffect(() => {
  const rpc = window.studio?.rpc;
  if (!rpc) return;

  const stop = rpc.register(
    'setBill',
    {
      description: 'Set the bill subtotal amount in USD.',
      params: {
        type: 'object',
        properties: {
          amount: { type: 'number', description: 'Subtotal amount in dollars.' },
        },
        required: ['amount'],
        additionalProperties: false,
      },
    },
    (params) => {
      const amount = Number(params.amount);
      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error('Bill amount must be non-negative.');
      }
      setBill(amount.toFixed(2));
      return { bill: amount };
    },
  );

  return () => stop();
}, []);
```

### Security & cross-origin boundary

- **Host → guest messages** use `iframeWindow.postMessage(msg, previewOrigin)` targeting the exact preview origin (never `'*'`).
- **Host incoming listener** accepts messages only when `event.source === previewIframe.contentWindow` **and** `event.origin === previewOrigin` (rejecting opaque `'null'` origins).
- **Guest incoming listener** accepts requests and inference replies only when `event.source === window.parent`.
- Prototype-pollution property keys (`__proto__`, `constructor`, `prototype`) are rejected in schemas, `params`, and `result`.
- Everything crossing the boundary is deep-cloned as strict JSON data.

### Data model & Firestore Security Rules

| Collection path | Purpose | Client read | Client write |
| --- | --- | --- | --- |
| `prototypes/{id}/rpcSessions/{tabId}` | Per-tab heartbeat & advertised method list (`updatedAt`, `expiresAt`). | Denied | Denied |
| `prototypes/{id}/rpcCalls/{callId}` | Short-lived pending/claimed RPC call record. Carries `ownerUid`. | **Owner only** (`isAllowlisted() && isOwner(resource.data.ownerUid)`) | Denied |

Client writes to both subcollections are denied. All mutations go through `/api/v1/prototypes/{id}/rpc*` using the Firebase Admin SDK:

- The browser tab opens a live Firestore `onSnapshot` listener scoped to `where('ownerUid', '==', uid)`.
- When a pending call arrives, every open tab races to claim it via `POST .../claim`, which runs an atomic Firestore transaction transitioning `status` from `'pending'` to `'claimed'`. Only one tab wins (`200`); all others receive `409 rpc_call_already_claimed` and do **not** run the handler.
- The winning tab executes the handler through the preview `postMessage` bridge and posts the outcome via `POST .../result`.
- After `POST /rpc` reads the outcome (or times out), the call document is deleted immediately so `rpcCalls` does not accumulate stale records. Any orphaned expired records are also pruned opportunistically.
- On tab unmount or browser close (`pagehide`/`beforeunload`), the tab issues a `keepalive: true` disconnect call (`{ tabId, disconnect: true }`) so the last closed tab flips the prototype offline right away. If a tab exits abruptly without unloading, its session expires 30 seconds after its last heartbeat.

### HTTP routes

#### Caller routes (require `prototypes:call` scope or browser session)

| Method & Path | Description |
| --- | --- |
| `GET /api/v1/prototypes/{id}/rpc` | Lists the currently registered methods of the live session (`409 prototype_offline` if no fresh heartbeat). |
| `POST /api/v1/prototypes/{id}/rpc` | Invokes `{ method, params? }` and returns `{ result }` (up to `20`s timeout). |

#### Tab-side routes (require a signed-in browser session — API keys are rejected with `403 session_required`)

| Method & Path | Body | Description |
| --- | --- | --- |
| `POST /api/v1/prototypes/{id}/rpc/session` | `{ tabId, methods }` or `{ tabId, disconnect: true }` | Refreshes or removes a tab's live heartbeat (`30`s TTL). |
| `POST /api/v1/prototypes/{id}/rpc/calls/{callId}/claim` | `{ tabId }` | Atomically claims a `pending` call in a transaction. |
| `POST /api/v1/prototypes/{id}/rpc/calls/{callId}/result` | `{ tabId, ok: true, result }` or `{ tabId, ok: false, error: { code, message } }` | Submits the terminal outcome for a claimed call. |

### Limits

| Limit | Value |
| --- | --- |
| Heartbeat freshness window (session TTL) | `30` seconds (tab refreshes every `10`s) |
| Call timeout (`POST /rpc`) | `20` seconds (bridge timeout `18`s) |
| Request `params` max size | `64 KB` (`65,536` UTF-8 bytes of JSON) |
| Response `result` max size | `256 KB` (`262,144` UTF-8 bytes of JSON) |
| Max registered methods per prototype | `64` |
| Max properties per method `params` schema | `32` |
| Max method name length | `64` chars (`^[A-Za-z][A-Za-z0-9._-]{0,63}$`) |
| Max description length | `500` chars |
| Max error message length | `1,000` chars |

### RPC error codes

| Status | Code | Meaning |
| --- | --- | --- |
| `400` | `invalid_json` / `invalid_body` | Request body is not a JSON object. |
| `400` | `invalid_rpc_request` | Missing/bad `method` name or unsupported request field. |
| `400` | `invalid_rpc_params` | Missing required key, wrong primitive/enum type, forbidden key, or non-JSON value. |
| `400` | `invalid_rpc_method` / `invalid_rpc_schema` / `invalid_rpc_session` | Invalid descriptor in a `session` heartbeat. |
| `400` | `invalid_tab_id` | Missing or malformed `tabId`. |
| `401` | `unauthenticated` | Missing or invalid bearer token. |
| `403` | `insufficient_scope` | API key lacks `prototypes:call` scope. |
| `403` | `session_required` | API key used on a tab-only route (`session`, `claim`, or `result`). |
| `404` | `prototype_not_found` | Prototype does not exist or belongs to another user. |
| `404` | `rpc_method_not_found` | Method is not registered on the active session. |
| `404` | `rpc_call_not_found` | Call document does not exist or belongs to another user. |
| `409` | `prototype_offline` | No tab has sent a heartbeat within the last 30 seconds. |
| `409` | `rpc_call_already_claimed` | Another open tab already won the transactional claim. |
| `409` | `rpc_call_already_completed` | Result was already submitted for this call. |
| `409` | `rpc_call_not_claimed` | `result` was posted by a tab that does not hold the claim. |
| `410` | `rpc_call_expired` | Pending call expired before it could be claimed. |
| `413` | `rpc_params_too_large` | `params` exceeds `64 KB`. |
| `413` | `rpc_result_too_large` | Direct `/result` payload exceeds `256 KB` (the waiting caller receives `422 rpc_result_too_large`). |
| `422` | `rpc_handler_error` | Prototype handler threw or rejected with an error (message echoed in `error.message`). |
| `422` | `rpc_result_too_large` | Prototype handler returned more than `256 KB` of JSON. |
| `422` | `rpc_invalid_result` | Prototype handler returned a non-JSON-serializable value. |
| `499` | `rpc_aborted` | Caller aborted `POST /rpc` before a result arrived. |
| `504` | `rpc_timeout` | Open tab did not finish the call within `20` seconds. |

### Copy-ready `curl` commands (RPC)

List the live prototype's registered methods (with the prototype open in a Studio tab):

```bash
curl -sS "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN"
```

Call the built-in `rpc.list` method through the live preview bridge:

```bash
curl -sS -X POST "$STUDIO_URL/api/v1/prototypes/$PROTO_ID/rpc" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"method":"rpc.list","params":{}}'
```

Call `setBill`, `setTipPercent`, `setPeople`, and `getTotals` on the Tip splitter sample:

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
