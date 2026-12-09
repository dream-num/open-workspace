import { writeFile } from "node:fs/promises";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { resetPreferences, setLanguage } from "./support/localization";
import { menuItem, row, SERVER, side, startEmpty } from "./support/workspace";

/*
 * Text and fonts in the browser (G5; GLB-043 to GLB-048; GAT-23 to GAT-26): names in any language and direction in
 * Drive's lists, keys while an input method composes, lengths in graphemes, the order and search of names, and a
 * deployment's fonts. The rules themselves are tested without a browser, in platform/intl and beside the code;
 * here they hold on the built page.
 */

test.beforeEach(startEmpty);
test.afterEach(resetPreferences);

const ARABIC = "تقرير 2026.xlsx";
const MIXED = "Report تقرير (2)";
// A name that opens a right-to-left override and never closes it.
const SPOOF = "invoice\u202Etxt.exe";
const FAMILY = "👨\u200D👩\u200D👧\u200D👦";

/** A folder made as a program makes one, before the page opens, so that the page starts from exactly these names. */
async function folders(request: APIRequestContext, ...names: string[]) {
  for (const name of names) {
    const made = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "folder", name, parentId: null } });
    expect(made.status(), name).toBe(201);
  }
}
/** My files in the list layout, where every file is a row named by its name. */
async function listed(page: Page) {
  await page.goto("/#/files");
  await expect(page.getByRole("heading", { name: "My files" })).toBeVisible();
  await page.getByRole("radio", { name: "List layout" }).click();
}
/** Opens the dialog that renames a file. Its button shows when the pointer is on the row. */
async function rename(page: Page, value: string) {
  await row(page, value).hover();
  await row(page, value).getByRole("button", { name: "Rename", exact: true }).click();
}
/** The names of the rows, top to bottom. */
const names = (page: Page) => page.locator("tr.dr-row").evaluateAll((rows) => rows.map((element) => element.getAttribute("aria-label")));
const name = (page: Page, value: string) => row(page, value).locator("bdi");
const box = async (page: Page, selector: ReturnType<Page["locator"]>) => (await selector.boundingBox())!;
const noSidewaysScroll = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

test("GAT-23: an Arabic name in a list keeps its own direction and leaves the columns, the icons and the page where they are", async ({ page, request }) => {
  await folders(request, "Budget", ARABIC, MIXED, SPOOF);
  await listed(page);
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");

  // Each name is isolated and takes its direction from itself: Arabic right to left, the others left to right.
  for (const value of ["Budget", ARABIC, MIXED, SPOOF]) {
    await expect(name(page, value)).toHaveText(value);
    await expect(name(page, value)).toHaveCSS("unicode-bidi", "isolate");
  }
  await expect(name(page, ARABIC)).toHaveCSS("direction", "rtl");
  await expect(name(page, "Budget")).toHaveCSS("direction", "ltr");
  await expect(name(page, MIXED)).toHaveCSS("direction", "ltr");

  // The row around it is the interface's: the icon stands before the name, and every column where the plain row has it.
  const plain = row(page, "Budget");
  for (const value of [ARABIC, MIXED, SPOOF]) {
    const mixed = row(page, value);
    const icon = await box(page, mixed.locator(".dr-row-name > :first-child"));
    const text = await box(page, mixed.locator("strong"));
    expect(icon.x, value).toBeLessThan(text.x);
    for (const column of [1, 2, 3]) {
      expect((await box(page, mixed.locator("td").nth(column))).x, `${value}, column ${column}`).toBe((await box(page, plain.locator("td").nth(column))).x);
    }
    // What follows the name reads as it does in any other row: the override in a name does not reach it.
    await expect(mixed.locator("td").nth(1)).toHaveText(await plain.locator("td").nth(1).innerText());
    await expect(mixed.locator("td").nth(3)).toHaveText("—");
  }
  await noSidewaysScroll(page);

  // The field that renames it takes its direction from what is in it, so the cursor starts on the right.
  await rename(page, ARABIC);
  const field = page.getByLabel("Name", { exact: true });
  await expect(field).toHaveValue(ARABIC);
  await expect(field).toHaveAttribute("dir", "auto");
  await expect(field).toHaveCSS("direction", "rtl");
  await field.fill("Quarterly");
  await expect(field).toHaveCSS("direction", "ltr");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  // Inside the folder its name is the heading and a crumb, isolated there too.
  await row(page, ARABIC).dblclick();
  await expect(page.getByRole("heading", { name: ARABIC })).toBeVisible();
  await expect(page.locator(".dr-crumbs h1 bdi")).toHaveCSS("direction", "rtl");
  await noSidewaysScroll(page);
});

test("GAT-23: in a right-to-left interface the layout turns, and only the icons that point along the reading direction", async ({ page, request }) => {
  await folders(request, "Budget", ARABIC);
  await listed(page);
  await row(page, "Budget").dblclick();
  await expect(page.getByRole("heading", { name: "Budget" })).toBeVisible();
  const navigation = page.getByRole("navigation", { name: "Drive" });
  const panel = page.locator("main.dr-panel");
  const crumb = page.locator(".dr-crumbs svg.ow-mirror").first();
  expect((await box(page, navigation)).x).toBeLessThan((await box(page, panel)).x);
  await expect(crumb).toHaveCSS("transform", "none");

  // No right-to-left language is offered yet (decision 0009), so the direction is set as their choice will set it.
  await page.evaluate(() => { document.documentElement.dir = "rtl"; });
  expect((await box(page, navigation)).x).toBeGreaterThan((await box(page, panel)).x);
  // The arrow between the crumbs points the other way; the mark of a kind of file is a picture and does not turn.
  await expect(crumb).toHaveCSS("transform", "matrix(-1, 0, 0, 1, 0, 0)");
  await side(page, "My files").click();
  await expect(row(page, "Budget").locator(".dr-row-name svg").first()).toHaveCSS("transform", "none");
  // Text starts at the right edge of its cell now, and a Latin name is still read left to right within its own box.
  await expect(page.locator("table.dr-list th").first()).toHaveCSS("text-align", "start");
  const cell = await box(page, row(page, "Budget").locator("td").first());
  const text = await box(page, row(page, "Budget").locator("strong"));
  expect(cell.x + cell.width - (text.x + text.width)).toBeLessThan(text.x - cell.x);
  await expect(name(page, "Budget")).toHaveCSS("direction", "ltr");
  await expect(name(page, ARABIC)).toHaveCSS("direction", "rtl");
  await noSidewaysScroll(page);
});

test("GAT-24: Enter while an input method composes creates nothing, and shortcuts wait for the composition to end", async ({ page, request }) => {
  await folders(request, "Budget");
  await listed(page);
  await page.getByRole("button", { name: "New", exact: true }).click();
  await menuItem(page, "New folder").click();
  const field = page.getByLabel("Name", { exact: true });
  await field.fill("");

  // An input method holds "にほん" as a candidate, as while kana is being turned into kanji.
  const ime = await page.context().newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "にほん", selectionStart: 3, selectionEnd: 3 });
  await expect(field).toHaveValue("にほん");
  // Enter belongs to the input method now: the folder is not made and the dialog stays.
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Create", exact: true })).toBeVisible();
  await expect(field).toHaveValue("にほん");
  expect(await names(page)).toEqual(["Budget"]);
  // The candidate is confirmed as "日本"; Enter after that is the person's own and makes the folder.
  await ime.send("Input.insertText", { text: "日本" });
  await expect(field).toHaveValue("日本");
  await page.keyboard.press("Enter");
  await expect(row(page, "日本")).toBeVisible();
  expect(await names(page)).toEqual(["Budget", "日本"]);

  // A selected file and a key that would move it to the trash: while composing, the key is not a shortcut.
  await row(page, "Budget").click();
  await expect(page.getByRole("toolbar")).toContainText("1 selected");
  const press = (key: string, isComposing: boolean) => page.evaluate(([pressed, composing]) => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: pressed as string, bubbles: true, cancelable: true, isComposing: composing as boolean }));
  }, [key, isComposing]);
  await press("Delete", true);
  await press("Escape", true);
  await expect(page.getByRole("toolbar")).toContainText("1 selected");
  await expect(row(page, "Budget")).toBeVisible();
  await press("Escape", false);
  await expect(page.getByText("1 selected")).toHaveCount(0);
});

test("GAT-24: a name is limited and cut by the characters a person sees, and nothing is cut off at 200% zoom", async ({ page, request }) => {
  const long = `${FAMILY} 季度销售报告 e\u0301te\u0301 مُحَمَّد ${"very long name ".repeat(12)}`.trim();
  await folders(request, long, "Budget");
  await listed(page);
  const graphemes = (value: string) => [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(value)].length;

  // Two hundred and fifty families are 2750 UTF-16 units. The field holds two hundred of them, each whole.
  await rename(page, "Budget");
  const field = page.getByLabel("Name", { exact: true });
  await field.fill(FAMILY.repeat(250));
  const held = await field.inputValue();
  expect(graphemes(held)).toBe(200);
  expect(held).toBe(FAMILY.repeat(200));
  await field.fill(`${"é".repeat(199)}${FAMILY}${FAMILY}`);
  expect(await field.inputValue()).toBe(`${"é".repeat(199)}${FAMILY}`);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  // The long name is shortened by the browser at a character's edge, and the whole name stays what the row is called.
  await expect(row(page, long)).toBeVisible();
  await expect(name(page, long)).toHaveText(long);
  await expect(row(page, long).locator("strong")).toHaveCSS("text-overflow", "ellipsis");

  // 200% zoom of a 1440 by 900 window leaves 720 by 450 CSS pixels. The search, New and both rows are within them.
  await page.setViewportSize({ width: 720, height: 450 });
  await noSidewaysScroll(page);
  for (const part of [page.getByRole("searchbox", { name: "Search in Drive" }), row(page, long).locator("strong"), row(page, "Budget").locator("strong")]) {
    await expect(part).toBeVisible();
    const place = await box(page, part);
    expect(place.x).toBeGreaterThanOrEqual(0);
    expect(place.x + place.width).toBeLessThanOrEqual(720);
  }
});

test("GAT-25: names are in the order of the interface language, and change order with it", async ({ page, request }) => {
  await folders(request, "张伟", "李娜", "阿强", "File 10", "File 2", "apple", "Äpfel");
  await listed(page);
  // English: Latin first with 2 before 10, then Chinese by its strokes.
  await expect.poll(() => names(page)).toEqual(["Äpfel", "apple", "File 2", "File 10", "张伟", "李娜", "阿强"]);
  // The order a program is given for the same language is the same one.
  const search = async (collation: string) => (await (await request.post(`${SERVER}/workspace-api/capabilities/drive.file.search`, { data: { collation } })).json()) as { files: { name: string }[]; sort: { collation: { locale: string } } };
  expect((await search("en-US")).files.map((file) => file.name)).toEqual(await names(page));

  await setLanguage(request, "zh-CN");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  // Chinese: its own script first, by pinyin, then Latin.
  await expect.poll(() => names(page)).toEqual(["阿强", "李娜", "张伟", "Äpfel", "apple", "File 2", "File 10"]);
  const chinese = await search("zh-CN");
  expect(chinese.sort.collation.locale).toBe("zh-CN");
  expect(chinese.files.map((file) => file.name)).toEqual(await names(page));
});

test("GAT-26: search finds a name by the words of its own language and shows it as it was written", async ({ page, request }) => {
  await folders(request, "季度销售报告", "東京都庁の地図", "京都の地図", "분기 매출 보고서", "تقرير المبيعات", "Résumé", "Final report");
  await listed(page);
  const search = page.getByRole("searchbox", { name: "Search in Drive" });
  const found = async (question: string) => {
    await search.fill(question);
    await search.press("Enter");
    await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
    return names(page);
  };
  await expect.poll(() => found("报告")).toEqual(["季度销售报告"]);
  // Kyoto is not in Tokyo's metropolis, though its two characters stand there side by side.
  await expect.poll(() => found("京都")).toEqual(["京都の地図"]);
  await expect.poll(() => found("地図")).toEqual(["京都の地図", "東京都庁の地図"]);
  await expect.poll(() => found("보고서")).toEqual(["분기 매출 보고서"]);
  await expect.poll(() => found("مبيعات")).toEqual(["تقرير المبيعات"]);
  await expect.poll(() => found("resume")).toEqual(["Résumé"]);
  await expect.poll(() => found("rep fin")).toEqual(["Final report"]);
  await search.fill("port");
  await search.press("Enter");
  await expect(page.getByText("No matching files")).toBeVisible();
  // The name shown is the one stored, accents and all.
  await search.fill("resume");
  await search.press("Enter");
  await expect(name(page, "Résumé")).toHaveText("Résumé");
});

test("GLB-043: a deployment's fonts are declared by its page, fetched from its own origin and put first for their script", async ({ page, request, baseURL }) => {
  await folders(request, "Budget", "季度报告");
  // A stand-in for a deployment's fonts: two made-up families whose files are never real. What is checked is which
  // fonts the page names and where it asks for them, not how they look.
  const manifest = {
    version: 1,
    sets: [
      { family: "Stand-in Sans SC", scripts: ["Hans"], version: "1.000", license: "OFL-1.1", faces: [{ src: "sc/regular.woff2", format: "woff2", unicodeRange: "U+4E00-9FFF" }] },
      { family: "Stand-in Kufi", scripts: ["Arab"], version: "1.000", license: "OFL-1.1", faces: [{ src: "arabic/kufi.woff2", format: "woff2" }] },
    ],
  };
  const asked: string[] = [];
  const elsewhere: string[] = [];
  page.on("request", (sent) => {
    asked.push(sent.url());
    if (["font", "stylesheet"].includes(sent.resourceType()) && !sent.url().startsWith(`${baseURL}/`) && !sent.url().startsWith("data:")) elsewhere.push(sent.url());
  });
  // The deployment's page names its manifest in a meta tag; here the tag is put into the built page on its way in.
  await page.route((url) => url.origin === baseURL && url.pathname === "/", async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, body: (await answer.text()).replace("</head>", "<meta name=\"workspace-fonts\" content=\"fonts/manifest.json\"></head>") });
  });
  await page.route("**/fonts/manifest.json", (route) => route.fulfill({ json: manifest }));
  await page.route("**/fonts/**/*.woff2", (route) => route.fulfill({ status: 404, body: "" }));

  await listed(page);
  await expect(row(page, "季度报告")).toBeVisible();
  // The Chinese name brought its script: the deployment's family stands behind the interface's own and before the system's.
  await expect(page.locator("html")).toHaveAttribute("data-font-scripts", "Hans Hant Jpan Kore");
  // The manifest arrives after the first frame; once its faces are declared the stacks name its families.
  await expect(page.locator("style#ow-fonts")).toHaveCount(1);
  const family = await name(page, "季度报告").evaluate((element) => getComputedStyle(element).fontFamily);
  expect(family).toMatch(/^"?Google Sans Variable"?, .*"Stand-in Sans SC", "?PingFang SC"?, .*sans-serif$/);
  // Its face is declared from beside the manifest; Arabic, which nothing on the page is written in, is not.
  const rules = await page.locator("style#ow-fonts").evaluate((element) => element.textContent ?? "");
  expect(rules).toContain("font-family: \"Stand-in Sans SC\"");
  expect(rules).toContain("url(\"/fonts/sc/regular.woff2\") format(\"woff2\")");
  expect(rules).not.toContain("Stand-in Kufi");
  await expect.poll(() => asked.some((url) => url === `${baseURL}/fonts/sc/regular.woff2`)).toBe(true);
  expect(await page.evaluate(() => (globalThis as unknown as { openWorkspaceFonts: { state(): { sets: { family: string; version: string; license: string }[] } } }).openWorkspaceFonts.state().sets))
    .toEqual([{ family: "Stand-in Sans SC", scripts: ["Hans"], version: "1.000", license: "OFL-1.1" }, { family: "Stand-in Kufi", scripts: ["Arab"], version: "1.000", license: "OFL-1.1" }]);
  // No font and no stylesheet was asked of any origin but the page's own: no public font service.
  expect(elsewhere).toEqual([]);
});

test("GLB-043: a page whose deployment declares no fonts asks for none and keeps the interface's own", async ({ page, request, baseURL }) => {
  await folders(request, "Budget");
  const asked: string[] = [];
  const elsewhere: string[] = [];
  page.on("request", (sent) => {
    asked.push(sent.url());
    if (["font", "stylesheet"].includes(sent.resourceType()) && !sent.url().startsWith(`${baseURL}/`) && !sent.url().startsWith("data:")) elsewhere.push(sent.url());
  });
  await listed(page);
  await expect(row(page, "Budget")).toBeVisible();
  // The fonts are worked out once the page has drawn: nothing is in use, so nothing is declared or asked for.
  await expect(page.locator("html")).toHaveAttribute("data-font-scripts", "");
  expect(asked.filter((url) => url.includes("/fonts/manifest"))).toEqual([]);
  await expect(page.locator("style#ow-fonts")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--ow-font-family-display"))).toBe("");
  expect(elsewhere).toEqual([]);
});

test.describe("release font recovery", () => {
  // The optional manifest serves an existing Hebrew subset. The language remains independent from the four scripts in Drive.
  test.use({ locale: "he-IL" });

  test("GAT-32: Drive draws real system glyphs when offline fonts are unavailable and recovers the local manifest on reconnect", async ({ page, request, baseURL }, info) => {
    const samples = { Hans: "项目", Hant: "圖書", Jpan: "かな", Kore: "한글", Arab: "عمل" };
    await folders(request, ...Object.values(samples));
    const outside: string[] = [];
    let attempts = 0, restored = false, faceRequests = 0;
    const font = "Workspace Hebrew";
    const manifest = { version: 1, sets: [{ family: font, scripts: ["Hebr"], version: "5.3.2", license: "OFL-1.1",
      faces: [{ src: "hebrew.woff2", format: "woff2", unicodeRange: "U+0590-05FF" }] }] };
    const origin = new URL(baseURL!).origin;
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        outside.push(url.origin);
        await route.abort();
      } else if (url.pathname === "/") {
        const response = await route.fetch();
        const html = (await response.text()).replace("</head>", '<meta name="workspace-fonts" content="/release-fonts/manifest.json"></head>');
        await route.fulfill({ response, body: html });
      } else if (url.pathname === "/release-fonts/manifest.json") {
        attempts++;
        if (restored) await route.fulfill({ json: manifest });
        else await route.fulfill({ status: 503, body: "Unavailable" });
      } else if (url.pathname === "/release-fonts/hebrew.woff2") {
        faceRequests++;
        await route.fulfill({ path: "node_modules/@fontsource-variable/google-sans/files/google-sans-hebrew-wght-normal.woff2", contentType: "font/woff2" });
      } else await route.continue();
    });
    const state = () => page.evaluate(() => (window as unknown as { openWorkspaceFonts?: { state(): { manifest?: string } } }).openWorkspaceFonts?.state().manifest);
    await listed(page);
    await expect.poll(state).toBe("unavailable");
    await page.evaluate(() => document.fonts.ready);
    await page.context().setOffline(true);
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const cdp = await page.context().newCDPSession(page);
    const reports = [];
    try {
      await cdp.send("DOM.enable");
      await cdp.send("CSS.enable");
      const { root } = await cdp.send("DOM.getDocument");
      for (const [script, value] of Object.entries(samples)) {
        const label = name(page, value);
        await expect(label).toBeVisible();
        const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `tr.dr-row[aria-label="${value}"] bdi` });
        const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
        expect(fonts.some(face => face.glyphCount > 0 && !face.isCustomFont && !/last.?resort/i.test(face.familyName)), script).toBe(true);
        // An installed family can still render missing glyphs. Compare distinct characters in this row's actual font stack.
        const distinct = await label.evaluate(element => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 64;
          const context = canvas.getContext("2d")!;
          context.font = "32px " + getComputedStyle(element).fontFamily;
          const characters = [...element.textContent!.trim()].slice(0, 2).concat("\u0378");
          const masks = characters.map(character => {
            context.clearRect(0, 0, 64, 64);
            context.fillText(character, 6, 45);
            return Array.from(context.getImageData(0, 0, 64, 64).data).filter((_, i) => i % 4 === 3).join(",");
          });
          return new Set(masks).size;
        });
        expect(distinct, script).toBe(3);
        reports.push({ script, fonts });
      }
      const report = info.outputPath("rendered-system-glyphs.json");
      await writeFile(report, JSON.stringify(reports, null, 2));
      await info.attach("rendered-system-glyphs", { path: report, contentType: "application/json" });
      expect(attempts).toBe(1);
      restored = true;
      await page.context().setOffline(false);
      await expect.poll(state).toBe("ready");
      await expect.poll(() => page.evaluate(async family => (await document.fonts.load('16px "' + family + '"', "שלום")).length, font)).toBe(1);
      expect(faceRequests).toBe(1);
      expect(attempts).toBe(2);
      await expect(name(page, samples.Arab)).toBeVisible();
    } finally {
      await cdp.detach();
      await page.unrouteAll({ behavior: "wait" });
    }
    expect(outside).toEqual([]);
  });
});
