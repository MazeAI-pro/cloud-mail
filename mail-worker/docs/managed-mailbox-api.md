# Managed mailbox API (local implementation, unpublished)

These endpoints are implemented locally and have not been deployed. They use the existing public API token: `Authorization: <token>` (the raw token, without a `Bearer` prefix). They are intended for trusted server callers; do not expose the token to browsers or agents. Worker URLs include `/api`; internal Hono paths omit it.

Run the existing secret-protected initialization endpoint after updating the worker. Migration `v2_11DB` adds nullable `account.external_key` and its unique index; it is safe to run again. Existing accounts keep `NULL` keys. No tables or bindings are added.

## Ensure a mailbox

`POST /api/public/ensureMailbox`

```json
{"externalKey":"tada:dev:550e8400-e29b-41d4-a716-446655440000","displayName":"Alice"}
```

`externalKey` is `tada:<scope>:<UUID>`; scope allows 1–48 ASCII letters, digits, underscores or hyphens. Supply the same exact key on every retry. Optional `displayName` is a single line of at most 30 characters. Optional `localPart` (only on `mytada.ai`) creates a brand-new mailbox with the chosen prefix directly in one transaction (3–36 chars, `a-z0-9._-`, no leading/trailing/consecutive dots; `u` + 8 digits requires `allowGeneratedLocalPart: true` for server-suggested defaults). If the `externalKey` already owns a mailbox, `ensureMailbox` never mutates or renames it and returns `{address, created: false}`. If the requested address is occupied (including another mailbox's `previous_email`), it returns `409` and rolls back both `user` and `account`.

## Suggest and pre-check a prefix before creation

`POST /api/public/suggestMailboxAddress` accepts `{externalKey}` without creating any rows. If the mailbox already exists, it returns `{provisioned:true, address, suggestedLocalPart:null, domain}`. Otherwise it draws an unoccupied `u` + 8-digit default prefix (`suggestedLocalPart`) and returns `{provisioned:false, address:null, suggestedLocalPart, domain}` without persisting anything.

`POST /api/public/checkMailboxAddress` accepts `{externalKey, newLocalPart, allowGenerated?}` and checks syntax plus occupancy (`account.email`, `account.previous_email`, `user.email`) both before and after mailbox creation.

```json
{"code":200,"message":"success","data":{"address":"u12345678@mazeai.pro","created":true}}
```

The address uses an unbiased random integer from 10000000 through 99999999. `mazeai.pro` must be present in the existing `domain` environment setting. The account and its hashed random-password user are created in one D1 transaction using the default role. No password is returned. Repeated/concurrent calls return the original address and `created:false`. A disabled or soft-deleted account/user fails explicitly rather than being replaced. Preserve managed account rows: permanent deletion also deletes the only external-key mapping.

## Read a mailbox

`POST /api/public/emailList`

```json
{"ownerEmail":"u12345678@mazeai.pro","direction":"inbound","inReplyTo":"<parent@mazeai.pro>","since":"2026-10-19T00:00:00Z","afterEmailId":0,"timeSort":"asc","num":1,"size":20}
```

`ownerEmail` resolves one account and its user by exact case-insensitive address. Queries are restricted to both IDs and nondeleted emails; disabled/deleted accounts/users fail. Optional `direction` is `inbound` or `outbound`; omitting it reads both. Optional exact filters: database integer `emailId`, RFC `messageId`, RFC `inReplyTo`. `since` is an inclusive UTC ISO timestamp ending in `Z`; `afterEmailId` is an exclusive nonnegative integer cursor. Filters combine with AND. Pagination starts at `num:1`, defaults to `size:20`, and allows at most 100 rows per scoped page.

Existing `sendEmail`, `toEmail`, `sendName`, `subject`, `content`, `type`, `isDel`, `timeSort`, `num`, `size` filters remain available. For scoped requests, `sendEmail`, `toEmail`, `sendName`, `subject`, and `content` retain SQL LIKE behavior for patterns up to 50 UTF-8 bytes (including `%` and `_`). Longer filters support literal exact matches, `%literal%` (contains), `literal%` (prefix), and `%literal` (suffix), using parameterized comparisons that bypass the [D1 LIKE pattern limit](https://developers.cloudflare.com/d1/platform/limits/). Case matching remains ASCII case-insensitive; non-ASCII characters remain case-sensitive. Long patterns with `_`, internal `%`, or repeated `%` return code 400 rather than being truncated or changing meaning. As before, falsy filter values (including empty strings, `null`, `false`, and `0`) are ignored. Active filters must be strings without NUL characters; otherwise they return code 400. The isolated mytada endpoint returns HTTP 400 for these invalid patterns; the legacy public API uses its existing error envelope. New filters require `ownerEmail`; legacy admin requests using only existing fields preserve their existing behavior.

The response remains `{code:200,message:"success",data:[...]}`. Scoped rows include all previous fields plus `messageId`, `inReplyTo`, `relation` (stored References header), `recipient` (existing JSON string), and `attachments`. Attachment metadata is `{attId,filename,mimeType,size,disposition,contentId,type}` and contains no storage keys or URLs. `emailId` is a database ID; the unchanged `/api/public/sendEmail` response contains an RFC `messageId`.

## Download an owned attachment

`POST /api/public/attachment`, with the same Authorization token:

```json
{"ownerEmail":"u12345678@mazeai.pro","emailId":123,"attId":456}
```

The email and attachment must belong to the exact account/user; deleted emails and inactive attachment records are rejected. Success returns binary data from the existing configured storage backend with its content headers. No caller-supplied URL or storage key is accepted. Errors use the existing `{code,message}` envelope (the public API convention uses the JSON code, not necessarily an HTTP error status).

## Local verification

From `mail-worker`, run `node node_modules/vitest/vitest.mjs run --config vitest.unit.config.js` (or `pnpm test:unit`). Tests use Wrangler's already-installed Miniflare D1 runtime and do not access deployed services. The Cloudflare worker-pool starter test remains in the separate `vitest.config.js` suite.

## Address rename

`POST /api/public/mailboxProfile` accepts `{externalKey}` and reads the existing active mailbox without creating it. `checkMailboxAddress` accepts `{externalKey,newLocalPart,allowGenerated?}` and returns `{available,address}` without writes. Prefixes are normalized to lowercase and support letters, digits, dots, underscores and hyphens, 3–36 characters; dots cannot be first, last or consecutive. The entire `u` + eight digits namespace (`^u[0-9]{8}$`) cannot be hand-picked (server-generated defaults draw from `u10000000`–`u99999999` and require `allowGenerated`/`allowGeneratedLocalPart`). This length requirement applies to new address requests; existing addresses retain their previous validation for profile reads and mail operations.

`POST /api/public/renameMailbox` is retired on both entrypoints and returns HTTP `410` with `errorCode: "address_change_disabled"`. The isolated `mytada.js` error handler keeps `message: "Request failed"` while attaching stable machine `errorCode`s (`invalid_local_part`, `reserved_local_part`, `address_unavailable`, `account_disabled`, `address_change_disabled`) when present.

For historically renamed mailboxes, the old address remains in `account.previous_email` as a **receive-only alias** of the same mailbox and is never released:

- Inbound mail to it is stored in the same account (`toEmail` keeps the old address), so sites registered with the old address keep reaching the user.
- It cannot send, and `ownerEmail` must be the current address for list/send/attachment calls.
- `checkMailboxAddress` reports it as unavailable; a unique index plus triggers (`RETIRED_MAILBOX_ADDRESS`) reject any insert or update that would assign it to another account, so neither renames, random default allocation nor admin/registration paths can reuse it. The triggers also reject clearing or overwriting `previous_email` and hard-deleting an account that has one.
- Each mailbox has one previous-address slot, so Cloud allows one successful rename per mailbox (`409 邮箱地址只能修改一次`); idempotent retries of the completed rename still return the current address.

Tada still owns the user-facing lifetime allowance in its user settings: after Cloud succeeds, it saves changed=true and the address before synchronizing Account with CAS. A partial failure is recovered from this same external identity's authoritative Cloud address, without another rename.

Schema: `v2_12DB` (also run by `/api/init` on deployments that use it) adds the nullable column, its unique index and three triggers. The isolated mytada deployment has no init route; apply `migrations/mytada/0001_account_previous_email_column.sql` and `0002_account_previous_email_guards.sql` explicitly before deploying the worker (see `docs/mytada-deployment.md`). Inbound alias lookup treats a database without the column as having no aliases, so a worker deployed before its migration keeps the old unknown-recipient behaviour.
