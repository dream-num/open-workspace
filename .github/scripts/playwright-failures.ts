import type { FullConfig, Reporter, Suite } from "@playwright/test/reporter";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapeHtml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export default class PlaywrightFailures implements Reporter {
  private suite!: Suite;

  onBegin(_config: FullConfig, suite: Suite) {
    this.suite = suite;
  }

  onEnd() {
    const summary = process.env.GITHUB_STEP_SUMMARY;
    const tests = this.suite.allTests().filter(test => ["flaky", "unexpected"].includes(test.outcome()));
    if (!summary || !tests.length) return;

    const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const database = process.env.WORKSPACE_DATABASE || "sqlite";
    const storage = process.env.WORKSPACE_STORAGE || "local";
    const profile = [`database=${database}`, `storage=${storage}`];
    // Only report public service switches. Connection URLs and credentials stay in the job environment.
    const settings = ["WORKSPACE_DATABASE", "WORKSPACE_STORAGE", "WORKSPACE_TEST_EXPECT_COVERS",
      "WORKSPACE_TEST_EXPECT_MEDIA", "WORKSPACE_TEST_EXPECT_CALL_VOICE", "WORKSPACE_TEST_EXPECT_RECORDER"]
      .filter(name => process.env[name])
      .map(name => name + "=" + quote(process.env[name]!));
    const lines = ["### Playwright failures and retries", "",
      `Checkout <code>${escapeHtml(sha)}</code> · ${escapeHtml(profile.join(", "))}`, "",
      "From that checkout, install with <code>pnpm install --frozen-lockfile</code> and run <code>pnpm build</code> and <code>pnpm build:render</code>.",
      "Use the same database, storage and optional services as the failing step.", ""];
    for (const test of tests.slice(0, 30)) {
      const project = test.parent.project()!.name;
      const file = relative(process.cwd(), test.location.file);
      const failure = test.results.find(result => result.status !== test.expectedStatus && result.status !== "skipped");
      const error = failure?.errors[0];
      const assertion = stripVTControlCharacters(error?.message || error?.value ||
        `Expected ${test.expectedStatus}, received ${failure?.status || test.outcome()}.`);
      const target = quote(escapeRegex(file) + ":" + test.location.line);
      // Generated cases can share a file and line, including identical names in different describe blocks.
      const tags = test.tags.length ? "(?: @\\S+)*" : "";
      const grep = test.titlePath().slice(2).map(escapeRegex).join(tags + " ") + tags + "$";
      const command = [...settings, "pnpm test:e2e", "--project=" + quote(project), target, "--grep", quote(grep)].join(" ");
      lines.push(`<b>${test.outcome() === "flaky" ? "Passed on retry" : "Failed"} · ${escapeHtml(project)}</b> · ${escapeHtml(test.title)}`,
        "", "<pre>" + escapeHtml(assertion.slice(0, 1600)) + "</pre>", "<pre>" + escapeHtml(command) + "</pre>", "");
    }
    if (tests.length > 30) lines.push(`Showing 30 of ${tests.length} affected cases. The artifact contains the full report.`, "");
    lines.push("Download the Playwright report artifact and open <code>playwright-report/" +
      escapeHtml(process.env.GITHUB_ACTION || "") + "/index.html</code> to inspect the first retry's trace.", "");
    appendFileSync(summary, lines.join("\n") + "\n");
    if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, "PLAYWRIGHT_HAD_FAILURES=true\n");
  }
}
