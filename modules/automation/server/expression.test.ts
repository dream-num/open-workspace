import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, ExpressionError, parse, piecesOf, references, resolve, valueOf } from "@open-workspace/automation-contracts/expression";

/* The flow's runtime expressions: the subset of jq a flow reads and computes with (contracts/expression.ts). */

const run = (source: string, input: unknown = null, variables: Record<string, unknown> = {}) => evaluate(parse(source), { input, variables });
const context = { extract: { amount: 1200, due: "2026-12-01", lines: [{ item: "Pens", price: 2 }, { item: "Ink", price: 30 }] } };

test("paths read earlier steps' outputs, and a missing field reads as null", () => {
  assert.equal(run("$context.extract.amount", null, { context }), 1200);
  assert.equal(run("$context.extract.lines[1].item", null, { context }), "Ink");
  assert.equal(run("$context.extract.lines[-1].price", null, { context }), 30);
  assert.equal(run('.["a b"]', { "a b": 3 }), 3);
  assert.equal(run(".missing.deeper", {}), null);
  assert.equal(run("$workflow.input[0].data.name", null, { workflow: { input: [{ data: { name: "Budget" } }] } }), "Budget");
  assert.throws(() => run("$nowhere"), ExpressionError);
  assert.throws(() => run(".a.b", { a: 3 }), /A number has no field b/);
  assert.equal(run(".a.b?", { a: 3 }), null);
});

test("comparisons, logic, arithmetic and the alternative", () => {
  assert.equal(run("$context.extract.amount > 1000", null, { context }), true);
  assert.equal(run("$context.extract.amount > 1000 and $context.extract.due < \"2026-01-01\"", null, { context }), false);
  assert.equal(run("1 + 2 * 3 - 4 / 2"), 5);
  assert.equal(run("-(2) + 7 % 3"), -1);
  assert.equal(run(".a // \"none\"", { a: null }), "none");
  assert.equal(run("(.a | not) or false", { a: false }), true);
  assert.equal(run('"a" + "b"'), "ab");
  assert.deepEqual(run("{a: 1} + {b: 2}"), { a: 1, b: 2 });
  assert.deepEqual(run("[1, 2] + [3]"), [1, 2, 3]);
  assert.throws(() => run("1 / 0"), /divided by zero/);
  assert.equal(run("if . > 10 then \"big\" elif . > 5 then \"mid\" else \"small\" end", 7), "mid");
});

test("texts interpolate, objects and lists are built, and functions work on them", () => {
  assert.equal(run('"Invoice of \\($context.extract.amount) due \\($context.extract.due)"', null, { context }), "Invoice of 1200 due 2026-12-01");
  assert.deepEqual(run("{amount: $context.extract.amount, $item, \"due date\": .due, name}", { due: 1, name: "x" }, { context, item: 4 }),
    { amount: 1200, item: 4, "due date": 1, name: "x" });
  assert.deepEqual(run("$context.extract.lines | map(.price) | add", null, { context }), 32);
  assert.deepEqual(run("$context.extract.lines | map(select(.price > 5) | .item)", null, { context }), ["Ink"]);
  assert.deepEqual(run("[.[] | select(. > 1)]", [1, 2, 3]), [2, 3]);
  assert.equal(run("length", "hello"), 5);
  assert.equal(run('test("^inv")', "invoice"), true);
  assert.equal(run('test("ice$")', "invoice"), true);
  assert.equal(run('test("^paid$")', "unpaid"), false);
  assert.throws(() => run('test("a.b")', "acb"), /literal text/);
  assert.equal(run('contains("voi")', "invoice"), true);
  assert.equal(run('split(",") | join(" ")', "a,b"), "a b");
  assert.equal(run("tonumber + 1", "41"), 42);
  assert.equal(run('ascii_downcase | startswith("re")', "Refund"), true);
  assert.equal(run("has(\"a\")", { a: 1 }), true);
  assert.deepEqual(run("keys", { b: 1, a: 2 }), ["a", "b"]);
  assert.throws(() => parse("eval(.)"), /eval is not a function/);
  assert.throws(() => parse(". +"), /ends where a value is expected/);
  assert.throws(() => parse('"open'), /not closed/);
});

test("values are resolved all the way down, and expressions name what they read", () => {
  assert.deepEqual(resolve({ row: { Amount: "${ $context.extract.amount }", Note: "plain" }, list: ["${ 1 + 1 }"] }, { input: null, variables: { context } }),
    { row: { Amount: 1200, Note: "plain" }, list: [2] });
  assert.deepEqual(references(parse("$context.extract.amount > 1000 and ($context.other.x | length) > 0")),
    [{ variable: "context", path: ["extract", "amount"] }, { variable: "context", path: ["other", "x"] }]);
});

test("a value is pieces of text and chips for the editor, and back again unchanged", () => {
  const chip = { variable: "context", path: ["extract", "amount"] };
  assert.deepEqual(piecesOf("plain"), ["plain"]);
  assert.deepEqual(piecesOf("${ $context.extract.amount }"), [chip]);
  const mixed = valueOf(["Over \"limit\": ", chip, " \\ end"]);
  assert.deepEqual(piecesOf(mixed), ["Over \"limit\": ", chip, " \\ end"]);
  assert.equal(evaluate(parse(mixed.slice(2, -1)), { input: null, variables: { context } }), "Over \"limit\": 1200 \\ end");
  assert.equal(piecesOf("${ $context.extract.amount * 2 }"), undefined);
  assert.equal(valueOf([chip]), "${ $context.extract.amount }");
});

test("fromdateiso8601 compares UTC slot instants to the approval time", () => {
  assert.equal(run("fromdateiso8601", "1970-01-01T00:00:01Z"), 1);
  assert.equal(run("fromdateiso8601", "1970-01-01T00:00:01.500Z"), 1.5);
  assert.throws(() => run("fromdateiso8601", "2027-02-29T09:00:00Z"), ExpressionError);
  assert.throws(() => run("fromdateiso8601", "2027-02-01T09:00:00"), ExpressionError);
});
