import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("./dashboard.html", import.meta.url), "utf8");

test("dashboard.html never uses innerHTML", () => {
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(html));
});

test("dashboard.html loads nothing from other origins", () => {
  assert.ok(!/(src|href)=["']https?:/.test(html));
  assert.ok(!/@import|fonts\.googleapis/.test(html));
});

test("dashboard.html is dark by default with a light variant", () => {
  assert.match(html, /color-scheme:\s*dark/);
  assert.match(html, /prefers-color-scheme:\s*light/);
});

test("dashboard.html has no em or en dashes", () => {
  assert.ok(!/[\u2013\u2014]/.test(html));
});

test("dashboard.html honors the hidden attribute over author display rules", () => {
  assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
});
