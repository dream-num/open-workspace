import assert from "node:assert/strict";
import { test } from "node:test";
import { spokenText } from "./speech.ts";

test("a voice reads an answer's words without the marks of Markdown, and leaves code blocks out (V5-07)", () => {
  assert.equal(spokenText("The costs add up to **1300**."), "The costs add up to 1300.");
  assert.equal(spokenText([
    "## Summary", "", "- *Rent* is the largest cost", "- [ ] Food is `300`", "1. See [the sheet](https://example.test/s/1) or ![a chart](c.png)", "",
    "> Checked ~~twice~~ __once__.", "", "---", "", "```js", "const total = 1300;", "```", "Done.",
  ].join("\n")), "Summary\nRent is the largest cost\nFood is 300\n1. See the sheet or a chart\nChecked twice once.\nDone.");
  // A table is read row by row, without its rule.
  assert.equal(spokenText("| Item | Cost |\n| --- | ---: |\n| Rent | 1000 |\n| Food | 300 |"), "Item, Cost\nRent, 1000\nFood, 300");
  // Underscores and stars inside words and numbers are not emphasis.
  assert.equal(spokenText("Use snake_case_names and 2*3*4, <b>bold</b> and <https://example.test>."), "Use snake_case_names and 2*3*4, bold and https://example.test.");
  // An answer that is only code has nothing a voice reads.
  assert.equal(spokenText("```\nSELECT 1;\n```"), "");
  assert.equal(spokenText("~~~\nopen\n"), "");
  assert.equal(spokenText("成本合计 **1300**。"), "成本合计 1300。");
});
