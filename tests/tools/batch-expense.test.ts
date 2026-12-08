// Several expenses in one call: the handlers take { records, draft } and send two
// or more records as one QuickBooks batch POST. fetch is stubbed to answer that
// POST, so each test reads the request body the handler really built. No case
// triggers postBatch's resend, so nothing waits.
//
// Invented fixtures only — this repository is public (CLAUDE.md).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { clearLookupCache } from "../../src/client/index.js";
import * as expenseHandlers from "../../src/tools/handlers/expense.js";
import type { RecordsArgs, ToolResult } from "../../src/tools/records.js";
import { setOutputMode } from "../../src/utils/output.js";
import { departmentFinders } from "./department-fixtures.js";
import { oneRecord } from "./records-helpers.js";

type Callback<T> = (err: unknown, result: T) => void;
type Rec = Record<string, unknown>;
type RecordsHandler = (client: QuickBooks, args: RecordsArgs) => Promise<ToolResult>;

const createExpense = expenseHandlers.handleCreateExpense as unknown as RecordsHandler;
const editExpense = expenseHandlers.handleEditExpense as unknown as RecordsHandler;

const ACCOUNTS = [
  { Id: "10", Name: "Checking", FullyQualifiedName: "Checking", AcctNum: "1000", AccountType: "Bank" },
  { Id: "11", Name: "Card", FullyQualifiedName: "Card", AcctNum: "2100", AccountType: "Credit Card" },
  { Id: "12", Name: "Supplies", FullyQualifiedName: "Supplies", AcctNum: "6000", AccountType: "Expense" },
];

function purchase(id: string, syncToken: string, paymentType: string, account: { value: string; name: string }) {
  return {
    Id: id,
    SyncToken: syncToken,
    TxnDate: "2026-01-15",
    PaymentType: paymentType,
    AccountRef: account,
    Line: [
      {
        Id: "1",
        LineNum: 1,
        Amount: 100.0,
        DetailType: "AccountBasedExpenseLineDetail",
        AccountBasedExpenseLineDetail: { AccountRef: { value: "12", name: "Supplies" } },
      },
    ],
  };
}

const PURCHASES: Record<string, ReturnType<typeof purchase>> = {
  "700": purchase("700", "3", "Check", { value: "10", name: "Checking" }),
  "710": purchase("710", "7", "CreditCard", { value: "11", name: "Card" }),
};

// `direct` records every body sent to an entity's own endpoint, which is what
// one record uses and a batch must not.
function fakeClient() {
  const direct: Rec[] = [];
  const write = (body: Rec, cb: Callback<unknown>) => {
    direct.push(body);
    cb(null, { Id: String(body.Id ?? "900"), SyncToken: "9" });
  };
  const client = {
    endpoint: "https://qbo.test/v3/company/",
    realmId: "123",
    minorversion: 75,
    token: "SECRET-TOKEN-VALUE",
    ...departmentFinders(),
    findAccounts: (_c: unknown, cb: Callback<unknown>) => cb(null, { QueryResponse: { Account: ACCOUNTS } }),
    findClasses: (_c: unknown, cb: Callback<unknown>) => cb(null, { QueryResponse: { Class: [] } }),
    getPurchase: (id: string, cb: Callback<unknown>) => cb(null, structuredClone(PURCHASES[id])),
    createPurchase: write,
    updatePurchase: write,
  } as unknown as QuickBooks;
  return { client, direct };
}

interface BatchRequest {
  path: string;
  items: Rec[];
}

const realFetch = globalThis.fetch;

/** Answer every batch POST as fully saved and record each request. */
function stubBatch(): BatchRequest[] {
  const seen: BatchRequest[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const items = (JSON.parse(String(init.body)) as { BatchItemRequest: Rec[] }).BatchItemRequest;
    seen.push({ path: new URL(String(url)).pathname, items });
    const BatchItemResponse = items.map((item, index) => ({
      bId: item.bId,
      Purchase: { Id: String(901 + index), SyncToken: "9" },
    }));
    return new Response(JSON.stringify({ BatchItemResponse }), { status: 200 });
  }) as unknown as typeof fetch;
  return seen;
}

/**
 * The body each record sends on its own, as it looks on the wire (JSON drops
 * undefined fields), taken from one-record calls to the direct endpoint.
 */
async function singleCallBodies(handler: RecordsHandler, records: Rec[]): Promise<Rec[]> {
  const bodies: Rec[] = [];
  for (const record of records) {
    const { client, direct } = fakeClient();
    await handler(client, oneRecord({ ...record, draft: false }));
    assert.equal(direct.length, 1);
    bodies.push(JSON.parse(JSON.stringify(direct[0])) as Rec);
  }
  return bodies;
}

const textOf = (result: ToolResult) => result.content.map((c) => c.text).join("\n");

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

function onlyBatch(seen: BatchRequest[]): Rec[] {
  assert.equal(seen.length, 1);
  assert.match(seen[0].path, /\/batch$/);
  return seen[0].items;
}

/** The items a batch of `bodies` should hold, in record order. */
const batchItems = (operation: "create" | "update", bodies: Rec[]) =>
  bodies.map((body, index) => ({ bId: String(index), operation, Purchase: body }));

beforeEach(() => {
  clearLookupCache();
  // HTTP mode keeps the batch result inline instead of writing a report file.
  setOutputMode("http");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setOutputMode("stdio");
});

describe("create_expense with several records", () => {
  it("expense-create-batch: two records go as one batch POST of two Purchase creates", async () => {
    // Each record carries its own header department: batching does not share it.
    const records = [
      {
        payment_type: "Check",
        payment_account: "1000",
        txn_date: "2026-01-15",
        department_name: "North",
        lines: [{ amount: 100, account_name: "6000" }],
      },
      {
        payment_type: "CreditCard",
        payment_account: "2100",
        txn_date: "2026-01-16",
        department_name: "South",
        memo: "second",
        lines: [{ amount: 200, account_name: "6000", description: "shelving" }],
      },
    ];
    const bodies = await singleCallBodies(createExpense, records);
    const { client, direct } = fakeClient();
    const seen = stubBatch();

    const result = await createExpense(client, { records, draft: false });

    assert.deepEqual(onlyBatch(seen), batchItems("create", bodies));
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 created, 0 failed, 0 unknown/);
    assert.equal(occurrences(textOf(result), "Expense Created!"), 2);
  });
});

describe("edit_expense with several records", () => {
  it("expense-edit-batch: two records go as one batch POST of sparse updates with SyncToken and PaymentType", async () => {
    const records = [
      { id: "700", memo: "first" },
      { id: "710", lines: [{ line_id: "1", amount: 250 }] },
    ];
    const bodies = await singleCallBodies(editExpense, records);
    const { client, direct } = fakeClient();
    const seen = stubBatch();

    const result = await editExpense(client, { records, draft: false });

    const items = onlyBatch(seen);
    assert.deepEqual(items, batchItems("update", bodies));
    assert.deepEqual(
      items.map((item) => {
        const { Id, SyncToken, sparse, PaymentType } = item.Purchase as Rec;
        return { Id, SyncToken, sparse, PaymentType };
      }),
      [
        { Id: "700", SyncToken: "3", sparse: true, PaymentType: "Check" },
        { Id: "710", SyncToken: "7", sparse: true, PaymentType: "CreditCard" },
      ]
    );
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 updated, 0 failed, 0 unknown/);
  });
});
