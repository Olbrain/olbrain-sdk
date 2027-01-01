# @olbrain/js-sdk — reference for coding assistants

This file ships inside the npm package (`node_modules/@olbrain/js-sdk/AGENTS.md`).
It is the complete, offline reference for the public API. Everything here is
taken from the source. If it disagrees with the web docs, this file is right.
The type definitions are in `dist/index.d.ts`.

## Pick the right client

| You want to… | Use | Auth |
|---|---|---|
| Chat with a conversational agent (send a message, get a reply) | `AgentClient` | `apiKey: 'ak_…'` (the only kind issued today; `sk_live_`, `org_live_`, `sk_` and `org_` still pass validation) |
| Drop a chat bubble on a web page | `ChatWidget` (from the widget bundle) | same as `AgentClient` |
| Trigger workflow agents, read/control runs, resolve approvals | `Olbrain` | `apiKey: 'ak_…'` **or** `getIdToken` (Olbrain sign-in) |
| Drive a research agent (sessions, streamed turns, plans, reports) | `Olbrain#research` | `getIdToken` only. An `ak_` key gets `NotFoundError` (`agent_not_found`) |

These are two separate HTTP clients with different error rules. Both default to `https://webhook.olbrain.com`.
Don't mix their options.

## Install and import

```bash
npm install @olbrain/js-sdk
```

```ts
// ESM / TypeScript
import { AgentClient, Olbrain, OlbrainError } from '@olbrain/js-sdk';
// CommonJS
const { AgentClient, Olbrain } = require('@olbrain/js-sdk');
```

```html
<!-- Browser, core only: global `Olbrain` (so the class is `Olbrain.Olbrain`) -->
<script src="https://unpkg.com/@olbrain/js-sdk@1.6.0/dist/index.global.js"></script>
<!-- Browser, core + ChatWidget: global `OlbrainWidget` -->
<script src="https://unpkg.com/@olbrain/js-sdk@1.6.0/dist/widget.widget.global.js"></script>
```

`ChatWidget` is **not** exported from the main entry. Get it from the widget
bundle (`OlbrainWidget.ChatWidget`). Runtime requirements: global `fetch`,
`AbortController`, `TextDecoder`, `FormData` (Node 18+ or any modern browser).

---

## 1. `AgentClient` — conversational agents

```ts
const client = new AgentClient({
  agentId: 'your-agent-id',          // required, non-empty
  apiKey: process.env.OLBRAIN_API_KEY!, // required, see prefixes above
  baseUrl: undefined,                // default https://webhook.olbrain.com
  maxRetries: 2,                     // default 2; 0 = never resend (see Resends)
});

const sessionId = await client.createSession({ title: 'Support chat', userId: 'u_42' });
const reply = await client.sendAndWait(sessionId, 'Hello!');
console.log(reply.text, reply.tokenUsage?.totalTokens);
client.close();
```

The constructor throws `ValidationError` if `apiKey` is missing or has the
wrong prefix, or if `agentId` is empty. Chat calls are `POST {baseUrl}/api/agents/webhook/{agentId}`;
session reads are `GET {baseUrl}/api/agents/{agentId}/sessions/{id}` and `…/messages`. Every call sends
`Authorization: Bearer <apiKey>`. A key limited to one agent gets 404 for any other agent.

### Methods

| Method | Returns | Notes |
|---|---|---|
| `createSession(opts?: { title?, userId?, metadata?, userToken? })` | `Promise<string>` (session id) | Sends `title` (default `'Chat Session'`) to the agent **as the first message**, so the agent sees it. Throws `OlbrainError` if no `session_id` comes back. |
| `sendAndWait(sessionId, message, opts?: { metadata?, timeout?, userToken? })` | `Promise<ChatResponse>` | Waits for the agent's reply. `timeout` is in ms (default 30000). The message is trimmed. An empty string throws `ValidationError`. |
| `send(sessionId, message, opts?: { userToken? })` | `Promise<void>` | Same request as `sendAndWait`. It still waits for the server, then discards the reply. |
| `getSession(sessionId)` | `Promise<SessionInfo>` | Throws `SessionNotFoundError` for an unknown session (or one of another agent). |
| `updateSession(sessionId, updates)` | `Promise<SessionInfo>` | Always throws `OlbrainError`: the Olbrain API has no endpoint to change a session. |
| `deleteSession(sessionId)` | `Promise<void>` | Always throws `OlbrainError`: the Olbrain API has no endpoint to delete a session. |
| `getMessages(sessionId, limit = 100)` | `Promise<Message[]>` | Oldest first, at most 200. Throws on error. |
| `getSessionStats(sessionId)` | `Promise<SessionStats>` | Message count, total tokens and timestamps from the session. Throws on error. |
| `setPersonRecord(userId, table, values)` | `Promise<PersonRecord & { created }>` | Create or update your user's row in a per-person table. See "Person records". |
| `getPersonRecord(userId, table)` | `Promise<PersonRecord[]>` | Your user's rows in that table, oldest first; `[]` when none yet. |
| `listen(sessionId, onMessage, onError?)` | `Promise<void>` | Polls the session's messages every 2 s and calls `onMessage` once for each message that arrives after it starts (earlier ones are not replayed). A refused read (e.g. HTTP 401) goes to `onError(StreamingError)` and is retried with backoff (5 s doubling to 60 s). |
| `stopListening(sessionId)` | `void` | |
| `close()` | `void` | Stops every stream. |

### Signed-in users (`userToken`)

`userId` is only a label: the agent can't trust it, so per-person data tables
and memory don't follow it. To have the agent know **who** is chatting, sign
each logged-in user on your server and pass the token with every message:

```ts
import { SignJWT } from 'jose';

const userToken = await new SignJWT({})
  .setProtectedHeader({ alg: 'HS256' })
  .setSubject(String(user.id))
  .setExpirationTime('1h')
  .sign(new TextEncoder().encode(process.env.OLBRAIN_SIGN_IN_SECRET!));
const reply = await client.sendAndWait(sessionId, text, { userToken });
```

- The secret is the agent's sign-in secret (the same one its website chat uses for signed-in visitors). Keep it on your server.
- `sub`: your user's id as a **string**, 1–64 of `A–Z a–z 0–9 _ . : @ + -`. `exp` is required, at most 24 h ahead. `name` and `email` are optional.
- The same `sub` is the same person on the website chat and through the API.
- Sent as the `X-Olbrain-User-Token` header, only with your organization's own `ak_` key. A bad or expired token throws `AuthenticationError` (`user_token_invalid`). It is never treated as anonymous.

### Resends (`maxRetries`, `idempotencyKey`)

A chat message that fails with a timeout, a network error, a 502/503/504 or a
409 `message_in_progress` is resent, up to `maxRetries` times (1 s, then 2 s;
5 s after a 409). Every message carries an `Idempotency-Key` header, the same on
each of its resends, so the API answers a resend from the first reply: it is
never answered or charged twice. Each call gets a new key, so a person who sends
the same words twice ("yes", "yes") is answered twice.

To resend a message yourself (a "Tap to retry" button), pass the same
`idempotencyKey` (any 1–255 characters, such as a UUID) on both calls:
`sendAndWait(sessionId, text, { idempotencyKey })`. A different message under a
used key throws `NetworkError` with `statusCode` 422 and `code`
`idempotency_key_reused`.

### Person records (`setPersonRecord`, `getPersonRecord`)

Hand the agent what your app already knows about a user before they chat, and
keep it in step when it changes. The row lands in one of the agent's
**per-person** tables, filed under the same person as that user's `userToken`
(`userId` here = the token's `sub`). When they chat, the agent reads it as
their own: it can greet them by name and skip questions already answered.

```ts
await client.setPersonRecord('u_42', 'profiles', { name: 'Asha', city: 'Pune' });
await client.setPersonRecord('u_42', 'profiles', { city: '' }); // '' or null clears a field
const rows = await client.getPersonRecord('u_42', 'profiles');  // [] if none yet
```

- `table`: the table's name as a slug (`'Profiles'` is `'profiles'`), from the agent's **live** version. It must keep one row per person; any other table gives `409 not_a_person_table` (`NetworkError`), an unknown one `NotFoundError` (`table_not_found`).
- `values`: column key to value. Fields you don't send are kept. An unknown column or a wrong type is a 422 `NetworkError` naming the problem.
- One row per user: the first call creates it, later calls (and the agent's own saves) update it. If the agent somehow filed two rows for one user, writes get `409 several_rows` until one is deleted in Noesis.
- Only your organization's own server key (made by an owner) may call these; a share-link or system key throws `AuthenticationError` (403).
- `PersonRecord` is `{ entryId, values, createdAt?, updatedAt? }`.
- Calls are `PUT {baseUrl}/api/agents/{agentId}/tables/{table}/person` with `{ user_id, values }` and `POST …/person/read` with `{ user_id }`. The user id is never in the URL.

### Types

```ts
interface ChatResponse {
  text: string; sessionId: string; success: boolean;
  tokenUsage?: { promptTokens: number; completionTokens: number; totalTokens: number; cost?: number };
  modelUsed?: string; responseTimeMs?: number; error?: string;
}
interface Message { role: 'user' | 'assistant'; content: string; timestamp: string; metadata?: Record<string, any> }
interface SessionInfo { sessionId: string; title: string; status: 'active' | 'archived'; createdAt: string; messageCount: number; userId?: string; metadata: Record<string, any> }
interface SessionStats { sessionId: string; messageCount: number; totalTokens: number; createdAt: string; lastMessageAt?: string }
```

Check `success` as well as catching exceptions. A 200 response can still carry
`success: false` and an `error` string.

### Errors (`AgentClient`)

| HTTP | Thrown |
|---|---|
| 401, 403 | `AuthenticationError` |
| 404 | `SessionNotFoundError` (`.sessionId`) |
| 429 | `RateLimitError` (`.retryAfter` in seconds, if the server sent `Retry-After`) |
| other non-2xx | `NetworkError` (`.statusCode`) |
| fetch failure | `NetworkError` |
| timeout | The runtime's `AbortError` (a `DOMException`, **not** an `OlbrainError`) |

---

## 2. `ChatWidget` — embeddable chat UI (browser only)

```html
<script src="https://unpkg.com/@olbrain/js-sdk@1.6.0/dist/widget.widget.global.js"></script>
<script>
  const widget = new OlbrainWidget.ChatWidget({ agentId: '…', apiKey: 'ak_…' });
  widget.mount(); // or widget.mount('#chat') / widget.mount(element)
</script>
```

| Option | Default | |
|---|---|---|
| `agentId`, `apiKey` | — | required |
| `position` | `'bottom-right'` | `'bottom-left'`, `'custom'` |
| `theme` | `'auto'` | `'light'`, `'dark'` |
| `primaryColor` | `'#4f46e5'` | |
| `title` | `'Chat with us'` | |
| `greeting` | `'Hi! How can I help you today?'` | |
| `placeholder` | `'Type your message...'` | |
| `autoOpen` | `false` | |
| `persistSession` | `true` | Keeps the session id in `localStorage['olbrain_widget_session_id']` |
| `target` | `document.body` | |
| `onMessage(msg: Message)` | no-op | Called for every user **and** assistant message added to the UI |
| `baseUrl` | AgentClient default | |

Methods: `mount(target?) → Promise<void>`, `unmount()`, `open()`, `close()`,
`sendMessage(text) → Promise<void>`. `sendMessage` is ignored while a reply is
pending. The API key is visible to anyone who loads the page, and it can call
and bill the agent. Use it only for internal tools or testing, with a key limited
to one agent. For a public website, use the website chat embed code from the
agent's Website channel (Alchemist's hand-over shows it), which is locked to the
site's domains.

---

## 3. `Olbrain` — workflow agents, runs, approvals

```ts
const olbrain = new Olbrain({ apiKey: 'ak_…' });                         // server / script
// const olbrain = new Olbrain({ getIdToken: () => user.getIdToken() }); // signed-in Olbrain user (Firebase)
```

`OlbrainConfig`: `apiKey?` (must start `ak_`), `getIdToken?: () => Promise<string>`
(called before **every** request), `baseUrl?` (default `https://webhook.olbrain.com`),
and `timeoutMs?` (default 30000). Give **exactly one** of `apiKey` or
`getIdToken`, or the constructor throws `ValidationError`.

Every method takes the agent id first. Responses are the API's JSON with
snake_case keys. The one exception is `workflows.run`, which returns camelCase.

| Method | HTTP | Returns |
|---|---|---|
| `workflows.run(agentId, { payload?, variables? } = {})` | `POST /api/workflows/{agentId}/trigger` | `{ runId, status }` |
| `runs.list(agentId, { status?, limit? } = {})` | `GET /api/agents/{agentId}/runs` | `Run[]` |
| `runs.get(agentId, runId)` | `GET …/runs/{runId}` | `Run` |
| `runs.output(agentId, runId, stepId)` | `GET …/runs/{runId}/steps/{stepId}/output` | `{ run_id, step_id, output }` (the step's full output, up to 2 MB; `runs.get` keeps an 8 KB preview) |
| `runs.cancel / pause / retry / resume(agentId, runId)` | `POST …/runs/{runId}/{verb}` | `Record<string, unknown>` |
| `approvals.list(agentId, runId)` | `GET …/runs/{runId}/approvals` | `Approval[]` |
| `approvals.resolve(agentId, runId, { exceptionId, resolution, modifiedData? })` | `POST …/approvals/resolve` | `ResolveResult` |

```ts
interface Run { run_id: string; status: string; progress_percent?: number; started_at?: string | null;
  completed_at?: string | null; duration_seconds?: number | null; error?: string | null;
  summary?: { total_processed: number; successful: number; failed: number; exceptions: number; skipped: number } | null;
  [key: string]: unknown }
interface Approval { exception_id: string; step_id: string; item_id?: string | null; data?: Record<string, unknown> | null;
  error: string; requires_human_review: boolean; blocking: boolean }
// resolution: 'approved' | 'rejected' | 'modified'. Send modifiedData only with 'modified'.
interface ResolveResult { exception_id: string; resolution: string; all_resolved: boolean; resumed: boolean }
```

There is no SDK helper for waiting on a run, so poll `runs.get` yourself:

```ts
const { runId } = await olbrain.workflows.run(agentId, { payload: { url } });
let run = await olbrain.runs.get(agentId, runId);
const DONE = new Set(['completed', 'failed', 'canceled', 'cancelled']);
while (!DONE.has(run.status)) {
  const pending = await olbrain.approvals.list(agentId, runId);
  for (const a of pending) await olbrain.approvals.resolve(agentId, runId, { exceptionId: a.exception_id, resolution: 'approved' });
  await new Promise((r) => setTimeout(r, 3000));
  run = await olbrain.runs.get(agentId, runId);
}
```

The terminal status strings in that loop are an assumption. The SDK types
`status` as `string`, so check the values your agent actually returns.

### Errors (`Olbrain`, including `research`)

The error code and message come from the response body: `{error:{code,message}}`
or FastAPI's `{detail}`.

| Condition | Thrown |
|---|---|
| code is `insufficient_funds`, `credit_limit_exceeded`, `subscription_suspended`, `subscription_inactive` or `billing_unavailable` (any status) | `BillingError` (`.status`, `.code`) |
| 401 | `AuthenticationError` |
| 404 | `NotFoundError` (`.status = 404`, `.code`, e.g. `agent_not_found`) |
| 429 | `RateLimitError` (`.retryAfter` seconds) |
| any other non-2xx (403, 409, 422, 5xx…) | `ApiError` (`.status`, `.code`, `.message`, `.detail` = raw `detail`) |
| fetch failure, timeout, or your `AbortSignal` | `NetworkError` (`'Request timed out after Nms'`, `'Request aborted'`) |

`BillingError` and `NotFoundError` extend `ApiError`, and every error class
extends `OlbrainError`, so put the narrower `instanceof` checks first.

---

## 4. `olbrain.research` — research agents (sign-ins only)

```ts
const olbrain = new Olbrain({ getIdToken: () => auth.currentUser!.getIdToken() });
const r = olbrain.research;
```

All paths sit under `/api/agents/{agentId}/research`. The agent must be a
research agent that is bound to a screen in the user's org. Payloads are
passed through untyped (`any`) because their shape belongs to the
research-runtime service.

### Sessions and streamed turns

| Method | Returns |
|---|---|
| `sessions.create(agentId)` | session object (has `session_id`) |
| `sessions.list(agentId, { includeArchived? })` | sessions |
| `sessions.get / delete(agentId, sessionId)` | |
| `sessions.patch(agentId, sessionId, patch)` | partial session fields, passed through to research-runtime |
| `sessions.models(agentId, sessionId)` | available models |
| `sessions.setModel / setReviewModel(agentId, sessionId, model \| null)` | `null` resets to the default |
| `sessions.streamMessage(agentId, sessionId, input, { signal? })` | `AsyncGenerator` of frames |

`StreamMessageInput`: `{ content: string; attachments?; effort?; escalates_run_id?; command?; target_run_id? }`.

Stream frames come straight from research-runtime, unchanged: `{type:'text_delta', text}`,
`{type:'tool_use_start', …}`, `{type:'complete', …}` and `{type:'error', …}`.
A stream can wait up to 600 s for its first byte while the agent searches.
To cancel it, abort the `signal`.

```ts
const ac = new AbortController();
for await (const ev of r.sessions.streamMessage(agentId, sid, { content: 'Size the Indian EV charger market' }, { signal: ac.signal })) {
  if (ev.type === 'text_delta') process.stdout.write(ev.text);
  if (ev.type === 'error') throw new Error(ev.message ?? 'research error');
}
```

### Plans, attachments, runs, reports, review

| Method | |
|---|---|
| `plans.approve(agentId, sessionId, messageId, body = {})` | approve the plan proposed in a message |
| `plans.approveById(agentId, sessionId, planId, body = {})` | |
| `attachments.add(agentId, sessionId, files: Blob[])` | multipart upload; returns attachment refs to pass as `attachments` in `streamMessage` |
| `attachments.uploadUrl(agentId, sessionId, storagePath)` | `{ url }` |
| `runs.cancel / retry(agentId, runId)` | |
| `runs.activeJob(agentId, runId)` | active job, or `null` |
| `runs.resolveClaims(agentId, runId, resolutions)` | |
| `reports.get(agentId, runId, { version? })` | latest report, or the given version |
| `reports.artifactUrl(agentId, runId, profileId, format)` | |
| `reports.evidence(agentId, runId)` | |
| `reports.share.get / revoke(agentId, runId)`, `reports.share.set(agentId, runId, visibility)` | |
| `review.get(agentId, runId)` | |
| `review.run(agentId, runId)`, `review.apply(agentId, runId, findingIds)` | blocking, with a 600 s timeout |
| `review.stream(agentId, runId, { signal? })`, `review.streamApply(agentId, runId, findingIds, { signal? })` | streamed versions (AsyncGenerator of frames) |
| `templates.versions(agentId)` | |
| `messages.older(agentId, sessionId, beforeTs)` | one page of older messages, oldest first |

### Live reads (polling subscriptions)

These replace Firestore listeners. Each one returns an unsubscribe function,
and you **must** call it when you're done.

| Method | Callback gets | On read error |
|---|---|---|
| `live.session(agentId, sessionId, cb, { active? })` | session or `null` | `cb(null)` once |
| `live.messages(agentId, sessionId, cb, { active? })` | `Message[]` | keeps the last value (no call) |
| `live.plan(agentId, planId, cb, { active? })` | plan or `null` | `cb(null)` once |
| `live.run(agentId, runId, cb, { active? })` | run or `null` | `cb(null)` once |
| `live.reportVersions(agentId, runId, cb, { active? })` | versions array | `cb([])` once |
| `live.templateRuns(agentId, cb, { active? })` | runs array | keeps the last value |
| `live.runSteps(agentId, runId, cb)` | **all** steps so far, ordered by ts | `cb([])` if nothing has arrived yet |

How the polling subscriptions behave:

- They poll every 2 s while active and every 10 s once you call `sub.setActive(false)` (or pass `{ active: false }`).
- They skip polls while the browser tab is hidden.
- The callback fires only when the server's etag changes, so you won't get duplicate calls.
- `sub.refresh()` forces an immediate poll. When a `streamMessage` turn emits `complete`, the SDK refreshes that session's `live.messages` subscriptions for you.

`runSteps` follows an SSE stream instead of polling. It resumes from its
cursor after a reconnect and retries with backoff from 1 s to 30 s. It stops
on its own when the run ends. Its unsubscribe function has no
`setActive`/`refresh`.

```ts
const stop = r.live.run(agentId, runId, (run) => { if (run) render(run); });
// later
stop();
```

---

## Gotchas

- `AgentClient` and `Olbrain` parse errors differently, as described above.
- Never ship an `ak_` key or a server secret to a browser. Front ends should use `getIdToken`. Public websites should use the website chat embed code, not `ChatWidget` with a key.
