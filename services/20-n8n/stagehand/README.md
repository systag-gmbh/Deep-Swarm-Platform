# stagehand-flows

HTTP-Service, der in n8n definierte Browser-Flows mit Stagehand v4 (lokales Chromium) ausführt.

## API

`POST /run` mit Bearer-Token, Body-Beispiel siehe Haupt-README, Abschnitt Stagehand.

| Step | Felder | Zweck |
|---|---|---|
| `goto` | `url` | Navigation |
| `act` | `id`, `instruction`, `variables?` | Aktion, gecacht pro `flow` + `id` |
| `extract` | `id`, `instruction`, `schema` (JSON Schema), `selector?`, `screenshot?` | Ergebnis landet in `data.<id>`; `selector` (CSS) begrenzt den Kontext auf ein Element, trifft er nichts, wird die ganze Seite gelesen und der Trace zeigt `unscoped`. Das Element muss im Accessibility-Tree stehen (eigene Rolle, nicht `role="presentation"`), sonst fällt Stagehand still auf die ganze Seite zurück und loggt nur `Unable to narrow scope with locator`; `screenshot: true` schickt den Viewport mit, für Zustände, die nur sichtbar sind (Farben, Hervorhebungen) |
| `wait` | `state?`, `ms?` | Warten auf Ladezustand oder feste Zeit |
| `assert` | `id`, `urlContains` | Bricht ab, wenn die URL nicht passt |
| `eval` | `id`, `script` | JS im Seitenkontext, JSON-Rückgabe landet in `data.<id>` (für Dinge, die der Accessibility-Tree nicht zeigt, z. B. CSS-Zustände) |
| `attribute` | `id`, `instruction`, `attribute`, `selector?` | `observe` (LLM) findet die Elemente, der Service liest das HTML-Attribut am Element, an einem Vorfahren oder Nachfahren; Ergebnis `data.<id>` = `[{ value, text }]`, Reihenfolge nicht garantiert. Für Werte, die nur in Attributen stehen (z. B. `data-*`) |

`optional: true` (bei `extract` und `attribute`): Schlägt der Schritt fehl, läuft der Run weiter, `data.<id>` ist `null`, der Trace zeigt `ignored` mit `error`.

Jeder Step akzeptiert `when: { urlContains }`, sonst wird er übersprungen.

Variablen sind Klartext und werden in `%name%`-Platzhalter eingesetzt. Zugangsdaten kommen mit dem API-Aufruf und stehen damit in den n8n-Executions.

`goto` akzeptiert nur `http(s)`-URLs. Interne Hosts, auch die Services dieses Stacks, sind erreichbar: Wer den Token hat, kann sie über den Browser lesen.

## Limits

| Env | Default | Wirkung |
|---|---|---|
| `MAX_BROWSERS` | 2 | Gleichzeitige Läufe (Chromium-Instanzen) |
| `MAX_QUEUED` | 10 | Wartende Läufe, darüber HTTP 503 |
| `RUN_TIMEOUT_MS` | 300000 | Laufzeit pro Run, darüber HTTP 504 |
| `LLM_TIMEOUT_MS` | 60000 | Timeout pro LiteLLM-Aufruf (2 Retries) |
| `RUN_RETENTION_DAYS` | 7 | Tage, bis gespeicherte Läufe gelöscht werden |
| `LIVE_FRAME_MS` | 1000 | Intervall des Live-Screenshots (ms) |

Antwort: `data` (Extrakte), `trace` (Status pro Step: `ok`, `hit`, `miss`, `skipped`, `failed`; bei `extract`/`attribute` zusätzlich `unscoped`, wenn `selector` den Kontext nicht eingrenzen konnte, und `incomplete`, wenn Stagehand das Extract als unvollständig meldet). Step-Fehler liefern HTTP 422 mit `failedStep`.

## Cache

`/data/action-cache/<flow>/<id>.json` speichert Instruction und Action. Ändert sich die Instruction, wird der Eintrag verworfen. Eine neue `id` erzwingt ebenfalls neues Lernen.

Ein gecachter Schritt, dessen XPath nichts mehr trifft, wird automatisch neu gelernt.

Im Dashboard löscht „Clear cache“ in der Flow-Liste alle Einträge eines Flows (`DELETE /api/flows/<flow>/cache`).

`refreshCache: true` auf oberster Ebene des Bodys: Jeder `act`-Schritt ignoriert den Cache, lernt per `observe` neu und überschreibt den Eintrag bei Erfolg. Ein fehlgeschlagener Schritt lässt den alten Eintrag stehen. Das Dashboard zeigt das Flag in der Laufansicht.

## Dashboard

Port 3001 liefert ein Dashboard (Bearer `DASHBOARD_TOKEN`), das nur lesen und den Action-Cache eines Flows löschen kann, in diesem Stack über Caddy unter `https://localhost:8091`.

- Jeder Lauf wird in `/data/runs/<runId>/run.json` gespeichert: Steps mit Status und Fehlern, Stagehand-Logs (ab `info`, max. 500), Tokens, End-URL, extrahierte Daten. Fehlgeschlagene Läufe erhalten zusätzlich `failure.png`.
- Werte von `variables` werden nicht gespeichert, nur ihre Namen; Werte in Logs und Fehlern werden durch `***` ersetzt.
- Solange ein Lauf aktiv ist, zeigt die Detailansicht alle `LIVE_FRAME_MS` (Default 1000) einen Screenshot.
- Läufe älter als `RUN_RETENTION_DAYS` (Default 7) werden beim Start und stündlich gelöscht. Läufe, die bei einem Neustart aktiv waren, werden als `error: service restarted` markiert.

## Lokal

```bash
cp .env.example .env
npm ci
npm run dev
```

## Hinweise

- `zod` ist exakt auf die Version gepinnt, die `@browserbasehq/stagehand` mitbringt. Bei Renovate beide gemeinsam gruppieren.
- Läufe pro `flow` laufen seriell, da Chrome das Profilverzeichnis sperrt.
- Erfahrungen beim Bau von n8n-Flows mit Stagehand (Timeouts, Cache, Profil, Links, Debugging): [LEARNINGS.md](LEARNINGS.md)
