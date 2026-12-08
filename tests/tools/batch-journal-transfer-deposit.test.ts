// Several journal entries, transfers or deposits in one call: the handlers take
// { records, draft } and send two or more records as one QuickBooks batch POST.
// fetch is stubbed to answer that POST, so each test reads the request body the
// handler really built. No case triggers postBatch's resend, so nothing waits.
//
// Invented fixtures only — this repository is public (CLAUDE.md).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type QuickBooks from "node-quickbooks";

import { clearLookupCache } from "../../src/client/index.js";
import * as journalEntryHandlers from "../../src/tools/handlers/journal-entry.js";
import * as transferHandlers from "../../src/tools/handlers/transfer.js";
import * as depositHandlers from "../../src/tools/handlers/deposit.js";
import type { RecordsArgs, ToolResult } from "../../src/tools/records.js";
import { setOutputMode } from "../../src/utils/output.js";
import { departmentFinders } from "./department-fixtures.js";
import { oneRecord } from "./records-helpers.js";

type Callback<T> = (err: unknown, result: T) => void;
type Rec = Record<string, unknown>;
type RecordsHandler = (client: QuickBooks, args: RecordsArgs) => Promise<ToolResult>;

const createJournalEntry = journalEntryHandlers.handleCreateJournalEntry as unknown as RecordsHandler;
const editJournalEntry = journalEntryHandlers.handleEditJournalEntry as unknown as RecordsHandler;
const createTransfer = transferHandlers.handleCreateTransfer as unknown as RecordsHandler;
const createDeposit = depositHandlers.handleCreateDeposit as unknown as RecordsHandler;
const editDeposit = depositHandlers.handleEditDeposit as unknown as RecordsHandler;

const ACCOUNTS = [
  { Id: "10", Name: "Checking", FullyQualifiedName: "Checking", AcctNum: "1000", AccountType: "Bank" },
  { Id: "11", Name: "Savings", FullyQualifiedName: "Savings", AcctNum: "1020", AccountType: "Bank" },
  { Id: "12", Name: "Supplies", FullyQualifiedName: "Supplies", AcctNum: "6000", AccountType: "Expense" },
  { Id: "13", Name: "Sales", FullyQualifiedName: "Sales", AcctNum: "4000", AccountType: "Income" },
];

function journalEntry(id: string, syncToken: string) {
  const line = (lineId: string, postingType: string, value: string, name: string) => ({
    Id: lineId,
    LineNum: Number(lineId) + 1,
    Amount: 100.0,
    DetailType: "JournalEntryLineDetail",
    JournalEntryLineDetail: { PostingType: postingType, AccountRef: { value, name } },
  });
  return {
    Id: id,
    SyncToken: syncToken,
    TxnDate: "2026-01-15",
    Line: [line("0", "Debit", "12", "Supplies"), line("1", "Credit", "13", "Sales")],
  };
}

function deposit(id: string, syncToken: string, depositTo: { value: string; name: string }) {
  return {
    Id: id,
    SyncToken: syncToken,
    TxnDate: "2026-01-15",
    TotalAmt: 100.0,
    DepositToAccountRef: depositTo,
    Line: [
      {
        Id: "1",
        LineNum: 1,
        Amount: 100.0,
        DetailType: "DepositLineDetail",
        DepositLineDetail: { AccountRef: { value: "13", name: "Sales" } },
      },
    ],
  };
}

const JOURNAL_ENTRIES: Record<string, ReturnType<typeof journalEntry>> = {
  "600": journalEntry("600", "3"),
  "610": journalEntry("610", "7"),
};

const DEPOSITS: Record<string, ReturnType<typeof deposit>> = {
  "700": deposit("700", "2", { value: "10", name: "Checking" }),
  "710": deposit("710", "5", { value: "11", name: "Savings" }),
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
    getJournalEntry: (id: string, cb: Callback<unknown>) => cb(null, structuredClone(JOURNAL_ENTRIES[id])),
    getDeposit: (id: string, cb: Callback<unknown>) => cb(null, structuredClone(DEPOSITS[id])),
    createJournalEntry: write,
    updateJournalEntry: write,
    createTransfer: write,
    createDeposit: write,
    updateDeposit: write,
  } as unknown as QuickBooks;
  return { client, direct };
}

interface BatchRequest {
  path: string;
  items: Rec[];
}

const realFetch = globalThis.fetch;

/** Answer every batch POST as fully saved, under `entity`, and record each request. */
function stubBatch(entity: string): BatchRequest[] {
  const seen: BatchRequest[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const items = (JSON.parse(String(init.body)) as { BatchItemRequest: Rec[] }).BatchItemRequest;
    seen.push({ path: new URL(String(url)).pathname, items });
    const BatchItemResponse = items.map((item, index) => ({
      bId: item.bId,
      [entity]: { Id: String(901 + index), SyncToken: "9" },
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
const batchItems = (operation: "create" | "update", entity: string, bodies: Rec[]) =>
  bodies.map((body, index) => ({ bId: String(index), operation, [entity]: body }));

const jePair = (amount: number) => [
  { amount, posting_type: "Debit", account_name: "6000" },
  { amount, posting_type: "Credit", account_name: "4000" },
];

beforeEach(() => {
  clearLookupCache();
  // HTTP mode keeps the batch result inline instead of writing a report file.
  setOutputMode("http");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setOutputMode("stdio");
});

describe("create_journal_entry with several records", () => {
  const records = [
    { txn_date: "2026-01-15", memo: "first", lines: jePair(100) },
    { txn_date: "2026-01-16", doc_number: "JE-2", lines: jePair(200) },
  ];

  it("je-create-batch: two balanced records go as one batch POST of two JournalEntry creates", async () => {
    const bodies = await singleCallBodies(createJournalEntry, records);
    const { client, direct } = fakeClient();
    const seen = stubBatch("JournalEntry");

    const result = await createJournalEntry(client, { records, draft: false });

    assert.deepEqual(onlyBatch(seen), batchItems("create", "JournalEntry", bodies));
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 created, 0 failed, 0 unknown/);
    assert.equal(occurrences(textOf(result), "Journal Entry Created!"), 2);
  });

  it("an imbalanced record fails its own preflight and nothing is sent", async () => {
    const { client, direct } = fakeClient();
    const seen = stubBatch("JournalEntry");
    const imbalanced = {
      txn_date: "2026-01-16",
      lines: [
        { amount: 100, posting_type: "Debit", account_name: "6000" },
        { amount: 90, posting_type: "Credit", account_name: "4000" },
      ],
    };

    await assert.rejects(
      createJournalEntry(client, { records: [records[0], imbalanced], draft: false }),
      (error: Error) => {
        assert.match(error.message, /records\[1\]/);
        assert.doesNotMatch(error.message, /records\[0\]/);
        return true;
      }
    );
    assert.equal(seen.length, 0);
    assert.equal(direct.length, 0);
  });
});

describe("edit_journal_entry with several records", () => {
  it("je-edit-batch: two ids go as one batch POST of sparse updates, each with its own SyncToken", async () => {
    const records = [
      { id: "600", memo: "first" },
      { id: "610", lines: [{ line_id: "0", amount: 250 }, { line_id: "1", amount: 250 }] },
    ];
    const bodies = await singleCallBodies(editJournalEntry, records);
    const { client, direct } = fakeClient();
    const seen = stubBatch("JournalEntry");

    const result = await editJournalEntry(client, { records, draft: false });

    const items = onlyBatch(seen);
    assert.deepEqual(items, batchItems("update", "JournalEntry", bodies));
    assert.deepEqual(
      items.map((item) => {
        const { Id, SyncToken, sparse } = item.JournalEntry as Rec;
        return { Id, SyncToken, sparse };
      }),
      [
        { Id: "600", SyncToken: "3", sparse: true },
        { Id: "610", SyncToken: "7", sparse: true },
      ]
    );
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 updated, 0 failed, 0 unknown/);
  });
});

describe("create_transfer with several records", () => {
  it("transfer-create-batch: two records go as one batch POST of two Transfer creates", async () => {
    const records = [
      { from_account: "1000", to_account: "1020", amount: 100, txn_date: "2026-01-15" },
      { from_account: "1020", to_account: "1000", amount: 200, txn_date: "2026-01-16", private_note: "sweep" },
    ];
    const { client, direct } = fakeClient();
    const seen = stubBatch("Transfer");

    const result = await createTransfer(client, { records, draft: false });

    const checking = { value: "10", name: "Checking" };
    const savings = { value: "11", name: "Savings" };
    assert.deepEqual(
      onlyBatch(seen),
      batchItems("create", "Transfer", [
        { FromAccountRef: checking, ToAccountRef: savings, Amount: 100, TxnDate: "2026-01-15" },
        { FromAccountRef: savings, ToAccountRef: checking, Amount: 200, TxnDate: "2026-01-16", PrivateNote: "sweep" },
      ])
    );
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 created, 0 failed, 0 unknown/);
    assert.equal(occurrences(textOf(result), "Transfer Created!"), 2);
  });
});

describe("create_deposit with several records", () => {
  it("deposit-create-batch: two records go as one batch POST of two Deposit creates", async () => {
    const records = [
      { deposit_to_account: "1000", txn_date: "2026-01-15", lines: [{ amount: 100, account_name: "4000" }] },
      {
        deposit_to_account: "1020",
        txn_date: "2026-01-16",
        department_name: "South",
        memo: "second",
        lines: [{ amount: 200, account_name: "4000", description: "counter sales" }],
      },
    ];
    const bodies = await singleCallBodies(createDeposit, records);
    const { client, direct } = fakeClient();
    const seen = stubBatch("Deposit");

    const result = await createDeposit(client, { records, draft: false });

    assert.deepEqual(onlyBatch(seen), batchItems("create", "Deposit", bodies));
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 created, 0 failed, 0 unknown/);
    assert.equal(occurrences(textOf(result), "Deposit Created!"), 2);
  });
});

describe("edit_deposit with several records", () => {
  it("deposit-edit-batch: two records go as one batch POST of sparse updates with SyncToken and DepositToAccountRef", async () => {
    // Only the second record changes its total, under its own expected_total;
    // the first must still be held to its deposit's current total.
    const records = [
      { id: "700", lines: [{ line_id: "1", amount: 100, account_name: "4000" }] },
      { id: "710", expected_total: 150, lines: [{ line_id: "1", amount: 150, account_name: "4000" }] },
    ];
    const bodies = await singleCallBodies(editDeposit, records);
    const { client, direct } = fakeClient();
    const seen = stubBatch("Deposit");

    const result = await editDeposit(client, { records, draft: false });

    const items = onlyBatch(seen);
    assert.deepEqual(items, batchItems("update", "Deposit", bodies));
    assert.deepEqual(
      items.map((item) => {
        const { Id, SyncToken, sparse, DepositToAccountRef } = item.Deposit as Rec;
        return { Id, SyncToken, sparse, DepositToAccountRef };
      }),
      [
        { Id: "700", SyncToken: "2", sparse: true, DepositToAccountRef: { value: "10", name: "Checking" } },
        { Id: "710", SyncToken: "5", sparse: true, DepositToAccountRef: { value: "11", name: "Savings" } },
      ]
    );
    assert.equal(direct.length, 0);
    assert.ok(!result.isError);
    assert.match(textOf(result), /2 updated, 0 failed, 0 unknown/);
  });
});
