# Stagehand flows: learnings

Collected while building n8n flows that scrape public tender portals (eVergabe Bund, Deutsche eVergabe). Applies to every n8n flow that calls `POST http://stagehand:3000/run`.

## 1. Model: turn thinking off

- Reasoning models think by default. With GLM up to 96 % of the output tokens were reasoning, table extracts took 65 to 88 s and sometimes hung for more than 290 s.
- Point `STAGEHAND_LITELLM_MODEL` at a LiteLLM model entry with `litellm_params.reasoning_effort: "none"`. Afterwards 25 rows took about 31 s with `reasoning_tokens: 0`.
- `thinking: {"type": "disabled"}` is rejected by LiteLLM for OpenAI-compatible GLM endpoints (`UnsupportedParamsError`). `supports_reasoning: false` is only a metadata flag and turns nothing off.
- Without a JSON schema, `reasoning_effort: "none"` only moves the thinking text into `content`. Stagehand is not affected because `llm.ts` always sends `response_format` with `json_schema`.
- When extracts are slow, check `reasoning_tokens` and `original_model_group` in the LiteLLM UI under **Logs** first.
- A self-hosted model can still be slow without thinking: time to first token was sometimes over 30 s. Measured on one extract: 47.9 s step, of which 47.6 s `inferenceTimeMs`, snapshot 0.3 s, exactly one LLM call. The wait is on the model server, not in Stagehand. For flows that only process public data, a faster hosted model is an option.

## 2. Timeouts and retry

| Value | Where | Why |
|---|---|---|
| `RUN_TIMEOUT_MS: 600000` | `services/20-n8n/docker-compose.yml` | Runtime per `/run` |
| `LLM_TIMEOUT_MS: 300000` | same file | A hung LLM call is aborted and retried once, which still fits into the run |
| HTTP timeout `620000` | every n8n node calling `/run` | n8n must wait longer than Stagehand, otherwise the browser keeps running and holds one of the 2 slots (`MAX_BROWSERS`) |
| Retry On Fail: 2 tries, 5 s wait | every n8n node calling `/run` | Catches single hangs. Safe because every run starts with `goto` and clicks are cached |

- Fetch pages one after another (loop with IF), not in parallel. Runs of the same flow share the profile and the queue.
- Keep extracts small. 50 rows already exceeded the limit, 25 rows are safe.

## 3. Waiting

- Use `wait state: 'networkidle'` only right after `goto`. After clicks that reload via AJAX (Wicket, DevExtreme), `networkidle` is never reached and fails after 15 s.
- After such clicks use `wait ms: 2000` to `3000`. Whether the page really updated is then checked by the code node via row count and first row.

## 4. Action cache

- Only `act` is cached (`/data/action-cache/<flow>/<id>.json`). `extract`, `observe` and `attribute` always call the LLM.
- An entry is valid only while the instruction stays the same. Changing `${rowsPerPage}` inside an instruction triggers one relearn.
- **One id per page state.** The entry is an XPath. If the same id is clicked in different states (`next-page` on page 1 and on page 2, where the pager looks different), the entry is overwritten constantly or silently hits the wrong element.
- Change pages with one click on the page number from the "page 1" state: `id: page-${page}`. The page number must be visible on page 1, which sets `maxPages`.
- To see whether the cache works: the response `trace` shows `hit` (no LLM, about 100 ms) or `miss` (learned via `observe`) for each `act`.
- A cached click can succeed on the wrong element. Send the run once with `refreshCache: true` to relearn every `act` of that run, or press "Clear cache" for the flow in the dashboard.

## 5. The browser profile persists

- Stagehand uses one fixed profile per flow name (`preserveUserDataDir`). The site's cookies and `localStorage` survive every run.
- Never click toggles blindly (show/hide columns, checkboxes, sort by click). Run 1 turns them on, run 2 turns them off again.
- Pattern: read the state with `extract` (AI), build only the needed clicks in n8n, read again afterwards and check in code. eVergabe Bund: `Spalten prüfen` → `Spalten fehlen?` → `Spalten umschalten` → `Spalten bestätigen`.
- If a blind click cannot be avoided, a code node must check the result. Deutsche eVergabe: CPV selection and descending sort order.

## 6. What the AI sees

- `extract` reads the accessibility tree. Hidden columns (`display: none`) are missing from it entirely.
- States that only show in attributes are unreliable for the AI. Example: the active page number on eVergabe Bund is only marked with `aria-disabled="true"`. A description like "highlighted, not a link" returned wrong values.
- Prefer visible text, for example "Zeige x bis y von N": `firstRow` = x, which gives the page.
- Set `selector` as a scoping hint (e.g. `#datatable`). It must be in the accessibility tree. If it matches nothing, or matches but cannot be scoped, Stagehand reads the whole page and the trace reports `unscoped`. `incomplete` means Stagehand itself flagged the extract as not complete: check row counts in the code node.
- `aria-hidden="true"` on an open, focused Bootstrap modal does not hide it: Chrome keeps its content in the CDP accessibility tree (`ignored: false`). Check with `Accessibility.getPartialAXTree` before blaming it.
- Icon buttons with only a `title` (e.g. an X "aktiven CPV-Filter löschen") have an empty name in the tree; the title is only the description, so `observe` returns a named neighbour instead. Check a state change on a named element (e.g. the `class` of the filter button) with `attribute`.
- iframes: without `selector`, `extract` also sees iframe content. With a `selector` on the container around the iframe, the iframe content was gone and the step ended as `ignored`, not `unscoped`. Do not use a container around an iframe as `selector`.
- Before writing a flow, walk the page once with playwright-mcp (`browser_snapshot` shows the accessibility tree) and check column defaults, dropdown options, pager markup and iframes.

## 7. Checks in the code node

Every AI answer is checked before further processing and throws a clear error that names the step and the fix:

- Row count = `min(rowsPerPage, total - (page - 1) * rowsPerPage)`
- `firstRow` = `(page - 1) * rowsPerPage + 1`
- All rows already seen on an earlier page ⇒ wrong page click (a single shifted row is allowed, something new can appear during the run)
- Date parses and lies in the search window, the link contains the ID
- `more && page >= maxPages` ⇒ stop with a hint to raise `maxPages`

## 8. Extracting links

- Per the Stagehand docs, for fields with `format: 'uri'` the AI selects an element ID (e.g. `3-191`) and Stagehand replaces it with the real `href`. The LLM trace therefore shows IDs, the result shows URLs.
- Always set `format: 'uri'`. Without it, tests returned raw IDs (`"3-6"`, `"[0-191]"`) and once an invented URL.
- Even with `format: 'uri'` the AI sometimes returns a mangled ID (`"3-5:0-191"`). It cannot be mapped and validation reports `Invalid URL`. Measured: 1 in 5 calls for a link inside an iframe.
- Instruction and field description should describe the element ("Find the link whose visible text is …"), not the output format ("Return the link …"). Inside the iframe this did not lower the error rate (1 of 4 correct); opening the iframe page directly was what fixed it.
- Check every extracted link in code against an expected pattern (e.g. `/deutsche-evergabe\.de\/home\/DirectDocload\//i`) instead of trusting it.
- Two attempts in the same run (`pdf`, `pdf-2`) do not help: both read the same snapshot and failed together with `Invalid URL`.
- Links in iframes: read the iframe address with `attribute` (`src`) and open the iframe page directly in a second run. There the link sits in the main document of a small page. Result: 5 of 5 correct, compared to 4 of 5 and 1 of 4 inside the iframe.
- `attribute` over many rows (observe) can skip a single row between repeated titles (Deutsche eVergabe: 25 rows, 11 tenders, 1 missed). The flow now runs a second `attribute` with a differently worded instruction and merges both lists in code; whether that closes the gap is not measured yet.
- For a single link in an `<a href>`, prefer `attribute` with `attribute: 'href'` over `extract` with `format: 'uri'`: the AI only finds the element, the value is read from the HTML, so it cannot be mangled or invented.
- Do not use real values as examples in schema descriptions. A copied example number cannot be told apart from a real hit. Use neutral placeholders like `123456` or describe the format (`format dd.mm.yy`).

## 9. Debugging

- Stagehand log: `docker logs --since 30m $(docker ps --format '{{.Names}}' | grep -m1 stagehand) 2>&1 | grep -v '^\s*$' | tail -40`. Look for `inferenceTimeMs`, and for `Starting observation` or `Starting extraction` without a matching end (= hang).
- A timeout (HTTP 504) returns no `trace`. Then only the log shows which step started last.
- Token counts in the Stagehand log come from LiteLLM's `usage` field. If they show 0, LiteLLM returned no usage for that call: compare with the LiteLLM UI under **Logs**.
- Test single steps without n8n: inside the Stagehand container run `node -` with a `fetch` to `http://localhost:3000/run` and `Authorization: Bearer $API_TOKEN`. Not in parallel with a running flow that uses the same flow name.
- Keep tests small: an `extract` takes 20 to 60 s even without thinking, a hung call up to 300 s. A/B tests with many variants and 10 repetitions run for over 20 minutes. Prefer 2 variants and 5 repetitions.
- Node `fetch` in a test script aborts after 300 s without response headers (`UND_ERR_HEADERS_TIMEOUT`), even if Stagehand allows 600 s. Use at most 2 extracts per test run so a run stays under 300 s.
- `optional: true` hides errors: the step becomes `ignored`, `data.<id>` is `null`, and the reason is only in the `trace` under `error`. Look there first when a field is empty.

## 10. Working with flow files

- Flow JSON files are also edited in n8n (layout, `binaryMode`, export metadata). Read the current file before every change and patch it in place instead of regenerating it.
- After every change: check connections and expressions, run code nodes against mock data (luxon), then re-import into n8n.

## Known gaps in this service

- `steps.ts` replays a cached `act` without checking that the element still matches the stored `description`. A stale XPath that still hits some element can click the wrong one. Workaround: `refreshCache: true` relearns the step. An XPath that hits nothing (`act` returns `success: false`, log `Could not find an element for the given xPath(s)`) is relearned automatically.
