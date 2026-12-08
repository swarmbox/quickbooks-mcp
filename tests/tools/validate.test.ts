import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { toolDefinitions } from "../../src/tools/definitions.js";
import {
  validateToolArguments,
  suggestParameter,
  suggestClosest,
  ToolArgumentError,
  type ToolSchema,
} from "../../src/tools/validate.js";
import { oneRecord } from "./records-helpers.js";

function schemaFor(toolName: string): ToolSchema {
  const definition = toolDefinitions.find((t) => t.name === toolName);
  assert.ok(definition, `no tool definition named ${toolName}`);
  return definition.inputSchema as unknown as ToolSchema;
}

/** The schema of one record of a records-shaped write tool. */
function recordSchema(toolName: string): ToolSchema {
  const record = schemaFor(toolName).properties?.records?.items;
  assert.ok(record, `${toolName} declares no record schema`);
  return record;
}

function check(toolName: string, args: Record<string, unknown>): void {
  validateToolArguments(toolName, schemaFor(toolName), args);
}

function rejection(toolName: string, args: Record<string, unknown>): string {
  try {
    check(toolName, args);
  } catch (error) {
    assert.ok(error instanceof ToolArgumentError, "expected a ToolArgumentError");
    return error.message;
  }
  return assert.fail(`${toolName} accepted arguments it should have rejected`);
}

// A balanced two-line entry with nothing misspelled — the control for every
// rejection case below.
const VALID_LINES = [
  { account_name: "4000 Sales", amount: 100.0, posting_type: "Credit" },
  { account_name: "1000 Cash", amount: 100.0, posting_type: "Debit" },
];

describe("validateToolArguments", () => {
  it("accepts a well-formed call", () => {
    assert.doesNotThrow(() =>
      check("create_journal_entry", oneRecord({
        txn_date: "2026-01-31",
        doc_number: "42",
        memo: "Fixture",
        lines: VALID_LINES,
        draft: true,
      }))
    );
  });

  it("accepts a call that omits every optional parameter", () => {
    assert.doesNotThrow(() => check("get_balance_sheet", {}));
    assert.doesNotThrow(() => check("get_company_info", {}));
  });

  it("tolerates an undefined argument object", () => {
    assert.doesNotThrow(() => validateToolArguments("get_company_info", schemaFor("get_company_info"), undefined));
  });

  // The failure this whole module exists for: a date under the wrong key is not
  // an error, it is a journal entry posted on today's date instead.
  it("rejects an unknown parameter and names the one that was meant", () => {
    const message = rejection("create_journal_entry", oneRecord({
      date: "2025-12-31",
      lines: VALID_LINES,
    }));
    assert.match(message, /Unknown parameter "date"/);
    assert.match(message, /Did you mean "txn_date"\?/);
  });

  it("reports every unknown parameter in one pass", () => {
    const message = rejection("edit_journal_entry", oneRecord({
      id: "1",
      date: "2025-12-31",
      journal_number: "42",
    }));
    assert.match(message, /Unknown parameter "date".*Did you mean "txn_date"/);
    assert.match(message, /Unknown parameter "journal_number".*Did you mean "doc_number"/);
  });

  it("rejects a period parameter on an as-of report", () => {
    const message = rejection("get_balance_sheet", {
      start_date: "2026-01-01",
      end_date: "2026-01-31",
    });
    assert.match(message, /Unknown parameter "start_date"/);
    assert.match(message, /Did you mean "as_of_date"\?/);
  });

  it("rejects a filter the tool does not implement", () => {
    const message = rejection("list_accounts", { name_contains: "Sales" });
    assert.match(message, /Unknown parameter "name_contains"/);
    assert.match(message, /Valid parameters: account_type, active_only/);
  });

  it("rejects a missing required parameter", () => {
    const message = rejection("create_journal_entry", oneRecord({ lines: VALID_LINES }));
    assert.match(message, /Missing required parameter "records\[0\]\.txn_date"/);
  });

  it("treats an explicit null as missing for a required parameter", () => {
    const message = rejection("query", { query: null });
    assert.match(message, /Missing required parameter "query"/);
  });

  it("rejects an unknown parameter nested in a line, with its position", () => {
    const message = rejection("create_journal_entry", oneRecord({
      txn_date: "2026-01-31",
      lines: [VALID_LINES[0], { ...VALID_LINES[1], acount_name: "1000 Cash" }],
    }));
    assert.match(message, /Unknown parameter "acount_name" at "records\[0\]\.lines\[1\]"/);
    assert.match(message, /Did you mean "account_name"\?/);
  });

  it("rejects a required line field that is missing", () => {
    const message = rejection("create_journal_entry", oneRecord({
      txn_date: "2026-01-31",
      lines: [{ account_name: "4000 Sales", posting_type: "Credit" }],
    }));
    assert.match(message, /Missing required parameter "records\[0\]\.lines\[0\]\.amount"/);
  });

  // Some MCP transports hand arrays over as JSON strings, and the write
  // handlers already parse them. Validation has to see through that too, or the
  // nested checks apply to half the calls.
  it("sees into an array delivered as a JSON string", () => {
    const message = rejection("create_journal_entry", oneRecord({
      txn_date: "2026-01-31",
      lines: JSON.stringify([{ ...VALID_LINES[0], dept: "North" }]),
    }));
    assert.match(message, /Unknown parameter "dept" at "records\[0\]\.lines\[0\]"/);
  });

  it("rejects an unknown key in a nested object parameter", () => {
    const message = rejection("create_customer", {
      display_name: "North Supply",
      bill_address: { line1: "1 Example Way", city: "Springfield", zip: "00000" },
    });
    assert.match(message, /Unknown parameter "zip" at "bill_address"/);
    assert.match(message, /Valid parameters: line1, .*postal_code/);
  });

  // An edit whose every field was misspelled leaves nothing but the id, and
  // used to report success with a SyncToken that never advanced.
  it("rejects an edit with nothing to change", () => {
    const message = rejection("edit_journal_entry", oneRecord({ id: "1", draft: false }));
    assert.match(message, /no fields to change/);
    assert.match(message, /txn_date, memo, doc_number, lines/);
  });

  it("allows an edit that changes exactly one field", () => {
    assert.doesNotThrow(() => check("edit_journal_entry", oneRecord({ id: "1", memo: "Corrected" })));
  });

  it("does not treat a read tool's single argument as an edit", () => {
    assert.doesNotThrow(() => check("get_journal_entry", { id: "1" }));
    assert.doesNotThrow(() => check("delete_entity", oneRecord({ entity_type: "journal_entry", id: "1" })));
  });

  it("validates every declared tool against its own documented example", () => {
    // Guards against a schema that declares `required` keys it does not define
    // as properties — such a tool could never be called successfully.
    for (const definition of toolDefinitions) {
      const schema = definition.inputSchema as unknown as ToolSchema;
      for (const key of schema.required ?? []) {
        assert.ok(
          schema.properties && key in schema.properties,
          `${definition.name} requires "${key}" but does not declare it`
        );
      }
    }
  });
});

const BILL_RECORD = {
  vendor_name: "Acme Supply Co",
  txn_date: "2026-01-31",
  lines: [{ account_name: "6000 Supplies", amount: 100.0 }],
};

describe("records-shaped write tool arguments", () => {
  it("validate-reports-record-paths: names the record that omits a field or misspells one", () => {
    const { txn_date: _date, ...undated } = BILL_RECORD;
    const { vendor_name, ...unnamed } = BILL_RECORD;
    const message = rejection("create_bill", {
      records: [BILL_RECORD, undated, { ...unnamed, vender_name: vendor_name }],
    });
    assert.match(message, /Missing required parameter "records\[1\]\.txn_date"/);
    assert.match(message, /Unknown parameter "vender_name" at "records\[2\]".*Did you mean "vendor_name"\?/);
    assert.doesNotMatch(message, /records\[0\]/);
  });

  it("validate-edit-noop-per-record: refuses an edit record with nothing to change, stringified or not", () => {
    const records = [{ id: "800", memo: "Corrected" }, { id: "801" }];
    for (const delivered of [records, JSON.stringify(records)]) {
      const message = rejection("edit_bill", { records: delivered, draft: false });
      assert.match(message, /records\[1\].*no fields to change|no fields to change.*records\[1\]/);
      assert.doesNotMatch(message, /records\[0\]/);
    }
  });

  it("validate-flat-shape-hint: answers a flat-shape call with one error showing the records shape", () => {
    const message = rejection("create_bill", BILL_RECORD);
    assert.match(message, /wrap/i);
    assert.match(message, /"?records"?\s*:\s*\[\s*\{/);
    assert.doesNotMatch(message, /Unknown parameter|Missing required parameter/);
  });

  it("validate-flat-shape-hint: covers a flat delete and a record key left beside stringified records", () => {
    assert.match(rejection("delete_entity", { entity_type: "bill", id: "800", confirm: true }), /wrap/i);
    assert.match(
      rejection("create_bill", { records: JSON.stringify([BILL_RECORD]), memo: "Fixture" }),
      /wrap/i
    );
  });

  it("validate-flat-shape-hint: leaves a stray key no record declares as an ordinary unknown parameter", () => {
    const message = rejection("create_bill", { records: [BILL_RECORD], dry_run: true });
    assert.match(message, /Unknown parameter "dry_run"/);
    assert.doesNotMatch(message, /wrap|Missing required parameter/i);
  });
});

describe("suggestParameter", () => {
  it("prefers a candidate sharing a whole word over a shorter edit distance", () => {
    assert.equal(suggestParameter("date", ["txn_date", "draft", "memo"]), "txn_date");
  });

  it("matches a truncated name by prefix", () => {
    assert.equal(suggestParameter("account", ["account_name", "amount"]), "account_name");
  });

  it("declines to guess at an abbreviation it cannot resolve", () => {
    // "dept" shares no word with "department_name" and is not a prefix of it;
    // listing the valid names is more use than a confident wrong guess.
    assert.equal(suggestParameter("dept", ["department_name", "amount"]), undefined);
  });

  it("matches a single-character typo", () => {
    assert.equal(suggestParameter("memoo", ["memo", "lines"]), "memo");
  });

  it("returns nothing when no candidate is close", () => {
    assert.equal(suggestParameter("name_contains", ["account_type", "active_only"]), undefined);
  });

  it("is deterministic when candidates tie", () => {
    const valid = ["alpha_date", "beta_date"];
    assert.equal(suggestParameter("date", valid), suggestParameter("date", [...valid].reverse()));
  });
});

describe("suggestClosest", () => {
  const REPORTS = ["aged_payables", "aged_payable_detail", "aged_receivables", "general_ledger"];

  it("prefers the near-miss over the longer name that shares more words", () => {
    // The reason this exists alongside suggestParameter: token-first ranking
    // answers "aged_payable_detail" here, which is not what was meant.
    assert.equal(suggestClosest("aged_payable", REPORTS), "aged_payables");
    assert.equal(suggestParameter("aged_payable", REPORTS), "aged_payable_detail");
  });

  it("finds a plain typo", () => {
    assert.equal(suggestClosest("generl_ledger", REPORTS), "general_ledger");
  });

  it("stays quiet when nothing is close", () => {
    assert.equal(suggestClosest("payroll_summary", REPORTS), undefined);
  });

  it("is deterministic when candidates tie", () => {
    const valid = ["aaa_x", "aaa_y"];
    assert.equal(suggestClosest("aaa_z", valid), suggestClosest("aaa_z", [...valid].reverse()));
  });
});

// Item and class line parameters on the bill and expense write tools.
//
// These assert schema STRUCTURE rather than counting identifiers in the file:
// item_name and class_name already appear many times across the invoice,
// sales-receipt and bill schemas, each declaration spanning a property key, its
// sibling *_id description, and a lines or tool-level description. Any exact
// count would either fail a compliant implementation or reward skipping the
// description updates.

function lineProperties(toolName: string): Record<string, unknown> {
  const schema = recordSchema(toolName) as unknown as {
    properties: { lines: { items: { properties: Record<string, unknown> } } };
  };
  return schema.properties.lines.items.properties;
}

function lineRequired(toolName: string): string[] | undefined {
  const schema = recordSchema(toolName) as unknown as {
    properties: { lines: { items: { required?: string[] } } };
  };
  return schema.properties.lines.items.required;
}

const ITEM_LINE_TOOLS = ["create_bill", "edit_bill", "create_expense", "edit_expense"];
const EXPENSE_TOOLS = ["create_expense", "edit_expense"];

describe("item and class line parameters", () => {
  for (const tool of ITEM_LINE_TOOLS) {
    it(`${tool} declares item_name, item_id, qty and unit_price on its lines`, () => {
      const props = lineProperties(tool);
      for (const key of ["item_name", "item_id", "qty", "unit_price"]) {
        assert.ok(key in props, `${tool} line schema is missing ${key}`);
      }
    });
  }

  for (const tool of EXPENSE_TOOLS) {
    it(`${tool} declares class_name and class_id on its lines`, () => {
      const props = lineProperties(tool);
      for (const key of ["class_name", "class_id"]) {
        assert.ok(key in props, `${tool} line schema is missing ${key}`);
      }
    });
  }

  it("drops the amount requirement where qty + unit_price is an alternative", () => {
    // A line may give amount, OR both qty and unit_price; the handler enforces
    // that pair, so the schema cannot demand amount outright.
    for (const tool of ["create_bill", "create_expense"]) {
      assert.ok(
        !(lineRequired(tool) ?? []).includes("amount"),
        `${tool} still requires amount on a line`
      );
    }
  });

  it("leaves the amount requirement alone on the tools out of scope", () => {
    // create_deposit and create_vendor_credit carry the same literal and are
    // deliberately untouched — a whole-file grep would have swept them up.
    for (const tool of ["create_deposit", "create_vendor_credit"]) {
      assert.ok(
        (lineRequired(tool) ?? []).includes("amount"),
        `${tool} lost its amount requirement`
      );
    }
  });

  it("accepts a bill line carrying an item and a class", () => {
    assert.doesNotThrow(() =>
      check("create_bill", oneRecord({
        vendor_name: "Acme Supply Co",
        txn_date: "2026-01-31",
        lines: [{ item_name: "Widget", class_name: "North", amount: 100.0 }],
      }))
    );
  });

  it("still rejects an undeclared key on a bill line", () => {
    const message = rejection("create_bill", oneRecord({
      vendor_name: "Acme Supply Co",
      txn_date: "2026-01-31",
      lines: [{ item_name: "Widget", itm_class: "North", amount: 100.0 }],
    }));
    assert.match(message, /itm_class/);
  });
});

// Class on journal entry lines.
describe("journal entry line class", () => {
  const JE_TOOLS = ["create_journal_entry", "edit_journal_entry"];

  it("je-schemas-declare-class-params: both tools declare class_name and class_id as strings", () => {
    for (const tool of JE_TOOLS) {
      const props = lineProperties(tool) as Record<string, { type?: string }>;
      for (const key of ["class_name", "class_id"]) {
        assert.ok(key in props, `${tool} line schema is missing ${key}`);
        assert.equal(props[key].type, "string", `${tool} ${key} should be a string`);
      }
    }
  });

  it("je-edit-schema-documents-clear: edit descriptions of class_name and department_name explain \"\" clears", () => {
    const props = lineProperties("edit_journal_entry") as Record<string, { description?: string }>;
    for (const key of ["class_name", "department_name"]) {
      const description = props[key]?.description ?? "";
      assert.ok(description.includes('""'), `${key} description does not mention ""`);
      assert.match(description, /clear/i, `${key} description does not mention clear`);
    }
  });

  it("je-validator-accepts-class-line: class params pass validation on create and edit", () => {
    assert.doesNotThrow(() =>
      check("create_journal_entry", oneRecord({
        txn_date: "2026-01-31",
        lines: [{ account_name: "6000", amount: 100, posting_type: "Debit", class_name: "North" }],
      }))
    );
    assert.doesNotThrow(() =>
      check("edit_journal_entry", oneRecord({ id: "600", lines: [{ line_id: "0", class_id: "" }] }))
    );
  });
});
