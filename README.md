# QuickBooks MCP Server

An MCP server for QuickBooks Online — built for bookkeepers, CFOs, and accountants who use AI assistants in their daily workflow.

Ask your AI assistant to pull a P&L report, create a journal entry, or investigate an account balance — using plain language, not API payloads.

## Why This Server?

Intuit provides an [official MCP server](https://github.com/intuit/quickbooks-online-mcp-server) that's a solid starting point for developers exploring the QuickBooks API. This server takes a different approach: it's designed for **financial professionals working in production books**.

### Use natural language, not internal IDs

Intuit's server requires QuickBooks internal IDs for every reference — you need to look up a vendor's ID before creating a bill. This server resolves names automatically:

```
"Create a bill for Acme Supply Co, $100.00 to 6000 Supplies, dated 2025-01-15"
→ Vendor, account, and department names are resolved automatically
```

### Financial reports built in

This is the only QuickBooks MCP server with report tools. Pull a P&L, Balance Sheet, or Trial Balance — broken down by month, department, or class — without leaving your AI conversation.

### Safe by default

Every create and edit operation defaults to **draft/preview mode**. You see exactly what will be written to your books before committing. No accidental journal entries or misclassified expenses. For projects that should never write, see [Read-only mode](#read-only-mode).

### One query tool instead of dozens

Instead of separate search tools for each entity type, a single SQL-like `query` tool works across all QuickBooks entities. AI assistants write SQL naturally, and QuickBooks validates it — no field whitelists to maintain.

```
"SELECT * FROM Purchase WHERE TxnDate >= '2025-01-01' AND TxnDate <= '2025-01-31'"
```

### Production-ready credential management

Store credentials locally for personal use, or in AWS Secrets Manager for shared environments. OAuth tokens refresh automatically and persist across sessions.

### At a glance

| | Intuit Official | This Server |
|--|-----------------|-------------|
| **Audience** | Developers exploring the API | Bookkeepers, CFOs, accountants |
| **Name resolution** | Requires internal QB IDs | Resolves names automatically |
| **Financial reports** | None | P&L, Balance Sheet, Trial Balance |
| **Write safety** | Executes immediately | Draft preview by default |
| **Query approach** | Entity-specific search tools | SQL-like queries across all entities |
| **Credentials** | Local `.env` file | Local file or AWS Secrets Manager |
| **Distribution** | Clone from GitHub | `npx quickbooks-mcp` |

## Prerequisites

- **QuickBooks Developer Account**: Register at [developer.intuit.com](https://developer.intuit.com)
- **Node.js 18+**

## Installation Options

Choose the setup that fits your use case:

| Setup | Best For |
|-------|----------|
| [NPM Install](#option-1-npm-install) | Quick setup, using your own QuickBooks app |
| [Local Checkout](#option-2-local-checkout) | Development, customization |
| [AWS Mode](#option-3-aws-mode) | Shared/production environments |

---

## Option 1: NPM Install

The simplest way to get started. Credentials are stored locally on your machine.

### 1. Create a QuickBooks App

1. Go to [developer.intuit.com](https://developer.intuit.com) and sign in
2. Create a new app (or select an existing one)
3. Go to "Keys & credentials"
4. Note your **Client ID** and **Client Secret**
5. Under "Redirect URIs", add: `https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl`

### 2. Add to Claude Code

Add to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "npx",
      "args": ["-y", "quickbooks-mcp"]
    }
  }
}
```

### 3. Configure Credentials

Create `~/.quickbooks-mcp/credentials.json`:

```json
{
  "client_id": "your_client_id",
  "client_secret": "your_client_secret"
}
```

### 4. Authenticate

Once Claude Code is running, use the `qbo_authenticate` tool:

1. Call `qbo_authenticate` with no arguments to get an authorization URL
2. Open the URL in your browser and authorize the app
3. Copy the `code` and `realmId` from the redirect URL
4. Call `qbo_authenticate` again with the authorization code and realm ID

Your OAuth tokens will be saved and automatically refreshed.

---

## Option 2: Local Checkout

For development or customization.

### 1. Create a QuickBooks App

Follow the same steps as Option 1 above.

### 2. Clone and Build

```bash
git clone https://github.com/laf-rge/quickbooks-mcp.git
cd quickbooks-mcp
npm install
npm run build
```

### 3. Add to Claude Code

Add to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "node",
      "args": ["/path/to/quickbooks-mcp/dist/index.js"]
    }
  }
}
```

### 4. Configure Credentials

Create `~/.quickbooks-mcp/credentials.json` with your client credentials (same as Option 1), then run `qbo_authenticate` to complete the OAuth flow.

---

## Option 3: AWS Mode

For shared or production environments. Stores credentials in AWS Secrets Manager.

### 1. Create AWS Resources

**Create the secret in Secrets Manager:**

```bash
aws secretsmanager create-secret \
  --name prod/qbo \
  --secret-string '{
    "client_id": "your_client_id",
    "client_secret": "your_client_secret",
    "access_token": "your_access_token",
    "refresh_token": "your_refresh_token",
    "redirect_url": "https://developer.intuit.com/v2/OAuth2Playground/RedirectUrl"
  }'
```

**Store Company ID in SSM Parameter Store:**

```bash
aws ssm put-parameter \
  --name /prod/qbo/company_id \
  --value "your_company_id" \
  --type SecureString
```

### 2. Configure the Server

Create a `.env` file in the quickbooks-mcp directory:

```bash
QBO_CREDENTIAL_MODE=aws
AWS_REGION=us-east-2
QBO_SECRET_NAME=prod/qbo
QBO_COMPANY_ID_PARAM=/prod/qbo/company_id
```

> **Note**: Due to a [known Claude Code bug](https://github.com/anthropics/claude-code/issues/1254), environment variables from `.mcp.json` are not reliably passed to MCP servers. The `.env` file workaround is required.

### 3. Add to Claude Code

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "node",
      "args": ["/path/to/quickbooks-mcp/dist/index.js"]
    }
  }
}
```

### 4. IAM Permissions

The server needs these AWS permissions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue"
      ],
      "Resource": "arn:aws:secretsmanager:*:*:secret:prod/qbo*"
    },
    {
      "Effect": "Allow",
      "Action": ["ssm:GetParameter"],
      "Resource": "arn:aws:ssm:*:*:parameter/prod/qbo/*"
    }
  ]
}
```

---

## Inline Output Mode

By default, large responses (reports, query results) are written to `/tmp` files and the server returns a file path. This works well for Claude Code in terminal environments but breaks in **Claude Desktop** and **plugin environments** where the model cannot read from `/tmp`.

Set `QBO_INLINE_OUTPUT=true` to return all responses inline instead.

**Option A — via `.env` file** (recommended for local checkout):

Create a `.env` file in the quickbooks-mcp directory:

```bash
QBO_INLINE_OUTPUT=true
```

**Option B — via `.mcp.json` env block** (recommended for NPM install):

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "npx",
      "args": ["-y", "quickbooks-mcp"],
      "env": {
        "QBO_CREDENTIAL_MODE": "local",
        "QBO_INLINE_OUTPUT": "true"
      }
    }
  }
}
```

> **Note**: Due to a [known Claude Code bug](https://github.com/anthropics/claude-code/issues/1254), environment variables from `.mcp.json` are not reliably passed to MCP servers in some configurations. If Option B doesn't work, use the `.env` file workaround.

---

## Read-only mode

Set `QBO_READ_ONLY=true` to expose only the tools that cannot change QuickBooks data. Write tools are removed from the tool list, and calling one anyway returns `Tool <name> is not available: disabled by QBO_READ_ONLY`. `qbo_authenticate` stays available because it only stores local OAuth credentials, which a read-only project still needs for first-time setup and for recovering from a rejected refresh token.

To expose a narrower set, list tool names in `QBO_ENABLED_TOOLS`. Names are comma-separated and matched case-insensitively. Unknown names are ignored with a notice on stderr, and a list that leaves no tool exposed exposes none. Calling a tool outside the list returns `Tool <name> is not available: not listed in QBO_ENABLED_TOOLS`.

The two variables can be used together. With `QBO_READ_ONLY` off, the allowlist can name any tool, write tools included. With it on, the allowlist only narrows the read-only tools: a write tool in the list stays hidden, a notice on stderr names it, and calling it returns `Tool <name> is not available: disabled by QBO_READ_ONLY`.

`QBO_READ_ONLY` fails closed: a value other than the ones listed in the [Environment Variables](#environment-variables) table below turns read-only on and logs a notice naming the value.

```json
{
  "mcpServers": {
    "quickbooks": {
      "command": "npx",
      "args": ["-y", "quickbooks-mcp"],
      "env": {
        "QBO_CREDENTIAL_MODE": "local",
        "QBO_READ_ONLY": "true"
      }
    }
  }
}
```

Both variables also apply to the HTTP/Lambda transport, where `qbo_authenticate` is never exposed.

The read-only set follows each tool's `readOnlyHint` annotation, so new tools are classified automatically.

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `QBO_CREDENTIAL_MODE` | `local` | Credential storage: `local` or `aws` |
| `QBO_CLIENT_ID` | - | QuickBooks app Client ID (local mode) |
| `QBO_CLIENT_SECRET` | - | QuickBooks app Client Secret (local mode) |
| `QBO_CREDENTIAL_FILE` | `~/.quickbooks-mcp/credentials.json` | Custom credential file path. A leading `~` is expanded to your home directory, so it works in an MCP client's JSON `env` block where no shell is present to expand it. Refreshes lock the sibling `<file>.lock`, and the file records `access_token_expires_at` so the server knows when a refresh is due. |
| `QBO_INLINE_OUTPUT` | `false` | Return responses inline instead of writing to `/tmp` files. Required when using Claude Desktop or plugin environments where file-based output is not accessible to the model. |
| `QBO_SANDBOX` | `false` | Use QuickBooks sandbox environment. Also switches the "View in QuickBooks" deep links to `app.sandbox.qbo.intuit.com` so they cannot open the production company. |
| `QBO_READ_ONLY` | `false` | Expose only tools that cannot change QuickBooks data. Accepts `1`/`true`/`yes`/`on` (on) and unset/empty/`0`/`false`/`no`/`off` (off), case-insensitive; any other value fails closed to on. Local re-authentication via `qbo_authenticate` stays allowed because it changes no QuickBooks data. See [Read-only mode](#read-only-mode). |
| `QBO_ENABLED_TOOLS` | - | Comma-separated allowlist of tool names to expose (case-insensitive, e.g. `query,get_profit_loss`). Can be combined with `QBO_READ_ONLY`: with read-only on, it only narrows the read-only tools, and a listed write tool is refused as `disabled by QBO_READ_ONLY`. See [Read-only mode](#read-only-mode). |
| `QBO_PDF_FILE_NAME` | `{date} {type} {ref}.pdf` | File-name template for `get_transaction_pdf`. Placeholders: `{date}` (TxnDate as `YYYYMMDD`), `{type}` (e.g. `Purchase Order`), `{ref}` (document number, falling back to the id), `{id}`. `.pdf` is added if missing; path separators in values become `-`. |
| `AWS_REGION` | `us-east-2` | AWS region (aws mode) |
| `QBO_SECRET_NAME` | `prod/qbo` | Secrets Manager secret name (aws mode) |
| `QBO_COMPANY_ID_PARAM` | `/prod/qbo/company_id` | SSM parameter path (aws mode) |

---

## Available Tools

| Tool | Description |
|------|-------------|
| **Setup** | |
| `qbo_authenticate` | Set up OAuth credentials (local mode only) |
| `get_company_info` | Get connected company information |
| `get_preferences` | Get company preferences, led by the books closing date (or "none set"), with a digest of accounting, currency, sales and purchase settings |
| **Query & Reports** | |
| `query` | Run SQL-like queries against any QuickBooks entity |
| `list_accounts` | List chart of accounts with filtering; `active_only: false` includes inactive accounts |
| `get_profit_loss` | Profit & Loss report (by month, department, class, etc.) |
| `get_balance_sheet` | Balance Sheet report |
| `get_trial_balance` | Trial Balance report (`flags: true` adds a close-review pass for wrong-side and uncategorized/suspense balances) |
| `get_report` | Any of 24 other QuickBooks reports — A/R and A/P aging, customer and vendor balances, transaction lists, general ledger, journal, sales by customer/item/class/department, cash flow, and the detail variants |
| `query_account_transactions` | All transactions affecting a specific account (13 posting entity types, paginated, optional sub-account rollup; see `docs/entity-coverage.md` for limits) |
| `account_period_summary` | Period summary for an account (opening/closing balance, debits, credits, count) |
| **Journal Entries** | |
| `create_journal_entry` | Create one or more journal entries (validates debits = credits; lines take `entity_name`/`entity_type` and `class_name`) |
| `get_journal_entry` | Fetch a journal entry by ID |
| `edit_journal_entry` | Modify one or more existing journal entries (an edited line keeps its entity, class and department unless given; `""` clears `entity_name`, `class_name` or `department_name`) |
| **Bills** | |
| `create_bill` | Create one or more vendor bills (lines take an account or an item, plus `class_name` and `customer_name`; `sales_term_ref` sets payment terms and computes the due date when `due_date` is omitted) |
| `get_bill` | Fetch a bill by ID, including its payment terms |
| `edit_bill` | Modify one or more existing bills (`sales_term_ref` changes its payment terms and recomputes the due date unless `due_date` is given) |
| `create_purchase_order` | Create one or more purchase orders, draft-first. Vendor and item names must match exactly (or pass `vendor_id` / `item_id`). `ship_to` is a string or array of any number of rows, within 2000 characters. A `doc_number` another PO already uses is refused. A PO has no due date, so `due_date` and `sales_term_ref` are not offered; put a delivery date in the memo or a line description. A commit QuickBooks books differently from the preview is reported as an error |
| `get_purchase_order` | Fetch a purchase order by ID, with line IDs, ship-to, linked transactions and attachments |
| `edit_purchase_order` | Sparse-update one or more purchase orders: header fields, `status` (`Open` / `Closed`) and lines. `ship_to` replaces the whole address (`""` clears it). An edit that would delete every line is refused |
| **Expenses** | |
| `create_expense` | Create one or more expenses (Cash, Check, or Credit Card; payee may be a vendor, customer, or employee; lines take an account or an item, plus `class_name`) |
| `get_expense` | Fetch an expense by ID |
| `edit_expense` | Modify one or more existing expenses |
| **Sales Receipts** | |
| `create_sales_receipt` | Create one or more sales receipts with item lines |
| `get_sales_receipt` | Fetch a sales receipt by ID |
| `edit_sales_receipt` | Modify one or more existing sales receipts |
| **Invoices** | |
| `create_invoice` | Create one or more invoices with item lines (customer required) |
| `get_invoice` | Fetch an invoice by ID |
| `edit_invoice` | Modify one or more existing invoices |
| **Deposits** | |
| `create_deposit` | Create one or more bank deposits (lines take `entity_name`/`entity_type`) |
| `get_deposit` | Fetch a deposit by ID |
| `edit_deposit` | Modify one or more existing deposits (lines take `entity_name`/`entity_type`) |
| **Vendor Credits** | |
| `create_vendor_credit` | Create one or more vendor credits (lines take `customer_name`) |
| `get_vendor_credit` | Fetch a vendor credit by ID |
| `edit_vendor_credit` | Modify one or more existing vendor credits |
| **Bill Payments** | |
| `create_bill_payment` | Record one or more bill payments: pay bills and apply vendor credits, journal entries or deposits via `linked_txns` (the QBO "check" / pay-bills flow); each side is derived from the transaction, amounts default to the open amount and may be partial, and a $0 application needs no `payment_account`. Purchase links are refused (QuickBooks drops them), and a payment QuickBooks books differently from the preview is reported as an error |
| `convert_expense_to_bill_payment` | Replace a single-line A/P expense with an equivalent bill payment (check or credit card), on explicit request only. The expense is deleted and recreated as a bill payment applied to the listed bills, whose amounts must equal the expense total; draft-first, and a failed step is reported, not undone |
| `receive_payment` | Record one or more customer payments against open invoices (A/R counterpart to `create_bill_payment`); each line defaults to the invoice's open balance |
| `create_transfer` | Record one or more transfers between the company's own accounts (bank↔bank, credit-card paydown) |
| `get_bill_payment` | Fetch a bill payment by ID; signs each linked transaction by side (credit/charge) and flags unapplied amounts |
| **Accounts** | |
| `create_account` | Create an account or sub-account (`account_type` and/or `account_subtype`, `acct_num`, `description`, `parent`); draft-first. A sub-account takes its parent's type, and another type is refused. Names are unique among siblings (an inactive sibling still reserves its name), and a number an active account holds is refused, before any write |
| `edit_account` | Sparse-update an account by exact Id, number, name or `Parent:Child` path: name, number, description, type and subtype (always sent as a pair), `parent` to move it or `top_level: true` to move it to the top level. `active: false` deactivates it and cascades to every sub-account; it is refused while any balance-sheet account in the subtree carries a balance. `active: true` reactivates it alone, leaving its sub-accounts inactive |
| **Customers & Vendors** | |
| `create_customer` | Create a customer or sub-customer (name parts, contact info, addresses, hierarchy via `parent_ref`, `sales_term_ref`) |
| `get_customer` | Fetch a customer by ID with SyncToken, contact info, addresses, balance, hierarchy and active status |
| `edit_customer` | Modify a customer: name, contact info, addresses, notes, hierarchy, payment terms; `active: false` deactivates it |
| `create_vendor` | Create a vendor (name parts, title, company, contact info, `bill_address`, `sales_term_ref`, `vendor_1099`); draft-first. A display name already used by a customer, vendor or employee is refused before any write, naming each holder's list, id and stored name; the tool applies no naming convention and never renames or suffixes the name |
| `edit_vendor` | Sparse-update a vendor: name parts, contact info, `bill_address` (merged over the stored address), payment terms, 1099 flag; `active: false` deactivates it. A rename to a name another customer, vendor or employee uses is refused, naming each holder; the tool applies no naming convention. Read vendors with `query` |
| **Delete** | |
| `delete_entity` | Delete one or more transactions (journal entry, bill, invoice, deposit, sales receipt, expense, vendor credit, bill payment, purchase order) or attachments (`entity_type: attachable`) |
| **Attachments** | |
| `upload_attachment` | Upload a file (PDF, image, spreadsheet, etc.) and attach it to one or more transactions or entities; warns when a same-named file is already attached |
| `create_attachment_note` | Attach a text note (no file) to one or more transactions or entities |
| `get_attachment` | Fetch an attachment by ID: file name, size, note, category, links, and a temporary download URL (`download: true` saves the file locally in stdio mode) |
| `list_attachments` | List the attachments linked to one transaction or entity |
| `edit_attachment` | Edit an attachment's note, category or file name, and add, remove or re-flag its links |
| **Documents** | |
| `get_transaction_pdf` | Get QuickBooks' own PDF of a purchase order, invoice, estimate, sales receipt, credit memo or refund receipt. stdio saves it under `folder` (created if needed; default a new temp directory) and returns the path; HTTP returns it inline as a PDF resource (up to about 4.4 MB). File name from `QBO_PDF_FILE_NAME`. Read-only |

### Batching

The 11 transaction create tools (`create_journal_entry`, `create_bill`, `create_purchase_order`, `create_expense`, `create_sales_receipt`, `create_invoice`, `create_deposit`, `create_vendor_credit`, `create_bill_payment`, `create_transfer`, `receive_payment`), the 8 transaction edit tools (the `edit_*` counterparts of the first eight) and `delete_entity` take a list of records. A record holds that tool's fields, and `draft` (`confirm` for `delete_entity`) sits beside the list and applies to all of it. Parameter names elsewhere in this README are fields of a record.

`create_bill` with two records:

```json
{
  "records": [
    {
      "vendor_name": "Acme Supply Co",
      "txn_date": "2026-01-15",
      "department_name": "North",
      "lines": [{ "account_name": "6000 Supplies", "amount": 100.00 }]
    },
    {
      "vendor_name": "Acme Supply Co",
      "txn_date": "2026-01-15",
      "department_name": "South",
      "lines": [{ "account_name": "6000 Supplies", "amount": 200.00 }]
    }
  ],
  "draft": false
}
```

`delete_entity` records are `{ "entity_type": "bill", "id": "123" }` and may mix entity types.

- **1 to 30 records per call.** 30 is QuickBooks' batch limit. One record goes to the entity's own endpoint; two or more go as a single QuickBooks batch request.
- **All-or-nothing preflight.** Every record is resolved and validated before anything is sent. If any record fails, names an `id` another record already names (edits and deletes), or shares a purchase order `doc_number` with another, nothing is sent and the error names the records by position (`records[0]` is the first). A draft previews every record.
- **Per-record results.** The preflight is all-or-nothing, the write is not: QuickBooks accepts or refuses each record of a batch separately. The result opens with a tally and then has one block per record, each saved, failed (nothing written for it) or unknown (the response does not say; check QuickBooks before resending it). Resend only the failed records. The call is reported as an error only when no record was saved cleanly.

**Breaking change:** these tools no longer accept their fields at the top level. A call in the old flat shape is refused with one error saying to wrap the payload in `records`; to write one transaction, send a list of one.

The other write tools (accounts, customers, vendors, attachments, `convert_expense_to_bill_payment`) still take their fields at the top level.

### Attachments

`upload_attachment` and `create_attachment_note` are draft-by-default like every other write. The nine `get_*` transaction tools also show an Attachments section for the record they fetch.

Provide the file as `file_path` (stdio only) or as `file_content_base64` plus `file_name` (required over HTTP). Over HTTP the base64 payload passes through the model's context and Lambda's 6 MB request limit applies, so `file_content_base64` carries at most about 4.4 MB of file data. Use stdio mode for larger files.

### Naming Vendors, Customers, and Employees

Every write tool that can attribute a line or a header to a name list accepts a
name and resolves it to an ID, the same way `account_name` and
`department_name` do. Which parameter you get depends on what QuickBooks will
actually store there:

| Parameter | Where it applies | Accepts |
|-----------|------------------|---------|
| `entity_name` + `entity_type` | `create_deposit` / `edit_deposit` lines, `create_journal_entry` / `edit_journal_entry` lines, `create_expense` / `edit_expense` header payee | Vendor, Customer, or Employee. `entity_type` defaults to `Vendor`. |
| `customer_name` | `create_bill` / `edit_bill`, `create_expense` / `edit_expense`, `create_vendor_credit` / `edit_vendor_credit` lines | Customer only — QuickBooks stores a `CustomerRef` on these lines and has no vendor or employee option. |
| `vendor_name` | `create_bill`, `create_vendor_credit`, `create_bill_payment`, `create_purchase_order` / `edit_purchase_order` headers | Vendor only. The PO tools match the name exactly (case-insensitive) and refuse a partial match; the others take the first partial match. |
| `customer_name` (header) | `create_invoice`, `create_sales_receipt` | Customer only. Their item lines have no per-line entity. |
| `item_name` | `create_bill` / `edit_bill`, `create_expense` / `edit_expense`, `create_purchase_order` / `edit_purchase_order` lines | An Item, posting the line as `ItemBasedExpenseLineDetail` instead of against a GL account. Mutually exclusive with `account_name` on the same line. The PO tools match exactly (a `Parent:Child` path must match in full) and refuse an ambiguous or inactive item. |
| `class_name` | `create_bill` / `edit_bill`, `create_expense` / `edit_expense`, `create_journal_entry` / `edit_journal_entry` lines | A Class. Line-level, and distinct from the header-level `department_name` — QuickBooks stores it inside whichever line detail the line uses. |
| `sales_term_ref` | `create_bill` / `edit_bill`, `create_invoice` / `edit_invoice`, `create_customer` / `edit_customer` headers | A Term, by exact name (case-insensitive) or Id; a miss lists the available names. On bills a missing `due_date` is computed from it (`txn_date` plus the term's days); an explicit `due_date` is kept, and date-driven terms need `due_date`. |

A vendor's display name must be unique across customers, vendors and employees; a vendor created or renamed with `create_vendor` or `edit_vendor` resolves by its new name in the other write tools straight away, and a vendor deactivated with `edit_vendor` stops resolving.

Each also has an `_id` form (`entity_id`, `customer_id`) if you already know the
internal ID. On edit tools, the rule for line parameters is:

- **omit** the parameter and a line addressed by `line_id` keeps the entity it
  already has;
- **name** one and it is set or replaced;
- **pass an empty string** (`entity_name: ""`) and it is cleared.

The header-level `department_name` on `edit_bill`, `edit_expense`, `edit_invoice`, `edit_sales_receipt` and `edit_deposit` follows the same rule: omit it to keep the document's department, name one to set it, or pass `""` to clear it.

See [`docs/quickbooks-api-limitations.md`](docs/quickbooks-api-limitations.md#entity-attribution-is-four-different-fields)
for the underlying QBO field shapes, which are not uniform.

### Parameter Names Are Enforced

Arguments are checked against the schema each tool advertises, before anything
runs. An unknown parameter is an error that names the closest valid one, a
missing required parameter is an error, and an `edit_*` call with no field to
change is an error rather than a write that reports success.

The alternative is silence. A handler reads the parameters it knows about, so a
misspelled one is simply absent: a create call that puts the date under the
wrong key posts on today's date, an as-of report asked for a date range returns
today's balances, and an edit whose fields are all misspelled comes back
"updated successfully" having changed nothing. None of those raise anything for
the caller to notice.

Relatedly, when QuickBooks accepts an update without advancing the record's
`SyncToken` — meaning the payload matched what was already stored — the edit
tools report no change instead of success.

---

## Token Refresh

The server refreshes OAuth tokens as needed and persists them back to your credential store (local file or AWS Secrets Manager).

- **Local mode** refreshes only when the access token is within 5 minutes of the `access_token_expires_at` recorded in the credential file, plus once after an auth error. **AWS mode** still refreshes on each request.
- **Locking.** Every local refresh holds an exclusive `flock` on `<credential file>.lock`, so a script or another server instance that honors the same lock can share the credential file without racing on Intuit's rotating refresh token. The lock file is never deleted.
- **Atomic writes.** The credential file is written to a 0600 temp file and renamed into place, so a crash never leaves a half-written file.
- **Platforms.** Locking is supported on macOS, Linux (glibc) and FreeBSD. Other platforms refuse to refresh rather than refresh without the lock (fail closed).

---

## Development

```bash
npm run dev      # Run in development mode
npm run build    # Build
npm test         # Run the test suite
```

Tests live in `tests/`, mirroring `src/`. They are TypeScript, compiled by
`tsconfig.test.json` into `dist-test/` and run by Node's built-in test runner —
no test framework dependency. Type errors in a test are build failures, so a
test referencing a renamed export fails loudly rather than silently skipping.
Anything needing a QuickBooks client passes a hand-written stand-in covering
just the calls under test, so the suite runs offline with no credentials.

---

## Troubleshooting

### "QuickBooks credentials not configured"

Run the `qbo_authenticate` tool to set up OAuth credentials (local mode only).

### "Authorization code expired"

Authorization codes are only valid for a few minutes. Start the OAuth flow again.

### Token refresh fails

- Check that your refresh token hasn't expired (~100 days)
- Verify your client credentials are correct
- Try re-authenticating with `qbo_authenticate`

### "the keyfile lock is busy"

Another process (a script or another server instance) held `<credential file>.lock` for the full 30 second wait because it is refreshing the token. Nothing was changed; retry shortly.

### "keyfile lock unavailable"

The platform doesn't support the `flock` lock (only macOS, Linux (glibc) and FreeBSD do), or the native binding failed to load. The server refuses to refresh without the lock, so run it on a supported platform or use AWS mode.

### AWS credential errors

- Ensure `.env` file has `QBO_CREDENTIAL_MODE=aws`
- Check your AWS credentials and permissions
- Verify the secret and parameter names match your configuration
