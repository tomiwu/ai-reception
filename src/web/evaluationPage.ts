import { GEMINI_PROMPT_VERSION_ID } from "../label/gemini/GeminiLabeler.ts";

export const evaluationPageHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Evaluation</title>
  <style>
    :root { color-scheme: dark; --bg: #0f1419; --text: #f5f7fa; --muted: #a8b3c2; --border: #2d3748; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); line-height: 1.35; }
    main { max-width: 90rem; margin: 0 auto; padding: 1rem 1.5rem 2rem; display: grid; gap: 1rem; }
    h1 { margin: 0; font-size: 2rem; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
    label { display: grid; gap: 0.25rem; font-size: 0.85rem; color: var(--muted); }
    input, button { font: inherit; }
    input[type="date"], button { padding: 0.4rem 0.6rem; border-radius: 0.4rem; border: 1px solid var(--border); background: #1a2230; color: var(--text); }
    button { cursor: pointer; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { border-bottom: 1px solid var(--border); padding: 0.5rem; vertical-align: top; }
    th { text-align: left; color: var(--muted); font-weight: 600; }
    tr.disagreement { background: rgba(220, 38, 38, 0.08); }
    img.frame { max-width: 10rem; max-height: 8rem; object-fit: contain; background: #111; border-radius: 0.35rem; }
    .no-photo { color: var(--muted); font-style: italic; }
    .answers { display: grid; gap: 0.35rem; }
    .marks { display: flex; gap: 0.25rem; margin-top: 0.25rem; }
    .marks button[aria-pressed="true"] { outline: 2px solid #93c5fd; }
    .truth { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-top: 0.35rem; }
    .scoreboard { display: grid; gap: 1.25rem; }
    .scoreboard section { display: grid; gap: 0.5rem; }
    .scoreboard h2 { margin: 0; font-size: 1.25rem; }
    .scoreboard h3 { margin: 0; font-size: 1rem; color: var(--muted); }
    .empty-state { color: var(--muted); font-style: italic; }
    a { color: #93c5fd; }
  </style>
</head>
<body>
  <main>
    <p><a href="/">Live dashboard</a></p>
    <h1>Evaluation</h1>
    <div class="scoreboard" id="scoreboard"></div>
    <h2>Test-set replay</h2>
    <p id="test-set-summary" class="empty-state">Loading test set…</p>
    <div class="toolbar">
      <label style="min-width: 20rem;">Draft Flash-Lite prompt
        <textarea id="draft-prompt" rows="3" style="width: 100%; font: inherit;"></textarea>
      </label>
      <button type="button" id="replay-live-prompt">Replay live Flash-Lite prompt</button>
      <button type="button" id="replay-draft-prompt">Replay draft prompt</button>
      <label style="min-width: 20rem;">Draft Decision 1 questions (JSON)
        <textarea id="draft-questions" rows="3" style="width: 100%; font: inherit;"></textarea>
      </label>
      <button type="button" id="replay-live-questions">Replay live Decision 1 questions</button>
      <button type="button" id="replay-draft-questions">Replay draft questions</button>
    </div>
    <div id="replay-comparison" class="scoreboard"></div>
    <h2>Frames</h2>
    <div class="toolbar">
      <label>From <input type="date" id="from-date"></label>
      <label>To <input type="date" id="to-date"></label>
      <label><input type="checkbox" id="disagreement-only"> Disagreement only</label>
      <label><input type="checkbox" id="rated-only"> Rated</label>
      <label><input type="checkbox" id="unrated-only"> Unrated</label>
      <button type="button" id="apply-filters">Apply</button>
    </div>
    <table>
      <thead>
        <tr>
          <th>Photo</th>
          <th>Time</th>
          <th>YOLOX</th>
          <th>Flash-Lite</th>
          <th>Decision 1</th>
          <th>Human truth</th>
        </tr>
      </thead>
      <tbody id="rows"></tbody>
    </table>
  </main>
  <script>
    const rowsEl = document.getElementById("rows");
    const scoreboardEl = document.getElementById("scoreboard");

    const yn = (value) => value === true ? "yes" : value === false ? "no" : "—";

    const windowTitle = (id) => id === "day" ? "Last 24 hours" : id === "week" ? "Last 7 days" : "All rated rows";

    const fmtNum = (value, digits, unit) => value === null ? "—" : value.toFixed(digits) + unit;

    const el = (tag, text, className) => {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (className !== undefined) node.className = className;
      return node;
    };

    const emptyState = (text) => el("p", text, "empty-state");

    const METRIC_HEADERS = ["Group", "Rated rows", "Accuracy", "Missed waiting guests", "False alerts",
      "Latency p50", "Latency p95", "Calls / day", "Cost / day (USD)"];

    const metricCells = (m) => [String(m.ratedRows), fmtNum(m.accuracy === null ? null : m.accuracy * 100, 1, "%"),
      String(m.missedWaitingGuests), String(m.falseAlerts), fmtNum(m.latencyP50Ms, 0, " ms"),
      fmtNum(m.latencyP95Ms, 0, " ms"), fmtNum(m.callsPerDay, 2, ""), fmtNum(m.costPerDayUsd, 4, "")];

    const metricsTable = (groups) => {
      if (groups.length === 0) return emptyState("No rated rows in this window.");
      const head = el("thead");
      const headRow = el("tr");
      headRow.append(...METRIC_HEADERS.map((name) => el("th", name)));
      head.append(headRow);
      const body = el("tbody");
      for (const group of groups) {
        const tr = el("tr");
        tr.append(el("td", group.label));
        if (group.metrics.empty) {
          const cell = el("td", "No rated rows", "empty-state");
          cell.colSpan = METRIC_HEADERS.length - 1;
          tr.append(cell);
        } else {
          tr.append(...metricCells(group.metrics).map((text) => el("td", text)));
        }
        body.append(tr);
      }
      const table = el("table");
      table.append(head, body);
      return table;
    };

    const renderScoreboard = (board) => {
      scoreboardEl.replaceChildren(...board.windows.map((window) => {
        const section = el("section");
        section.append(el("h2", windowTitle(window.window)));
        if (window.empty) {
          section.append(emptyState("No rated rows in this window."));
        } else {
          section.append(el("h3", "By evaluator"), metricsTable(window.byEvaluator),
            el("h3", "By prompt or question version"), metricsTable(window.byVersion));
        }
        return section;
      }));
    };

    const loadScoreboard = async () => {
      const response = await fetch("/api/evaluation/scoreboard");
      renderScoreboard(await response.json());
    };

    const renderReplayComparison = (comparison) => {
      const root = document.getElementById("replay-comparison");
      root.replaceChildren();
      const section = el("section");
      section.append(el("h2", "Replay vs live"));
      if (comparison.quotaStopped) section.append(emptyState(comparison.quotaStopped));
      section.append(el("p", comparison.live.label + " vs " + comparison.replay.label));
      const table = metricsTable([
        { label: comparison.live.label, metrics: comparison.live.metrics },
        { label: comparison.replay.label, metrics: comparison.replay.metrics },
      ]);
      section.append(table);
      if (comparison.disagreements.length > 0) {
        const list = el("ul");
        for (const row of comparison.disagreements) {
          list.append(el("li", "frame " + row.frameId + ": live " +
            yn(row.live.waitingGuest) + "/" + yn(row.live.staffPresent) + ", replay " +
            yn(row.replay.waitingGuest) + "/" + yn(row.replay.staffPresent)));
        }
        section.append(el("h3", "Disagreements"), list);
      } else {
        section.append(emptyState("No disagreements with human truth or live."));
      }
      root.append(section);
    };

    const loadTestSet = async () => {
      const response = await fetch("/api/evaluation/test-set");
      const data = await response.json();
      document.getElementById("test-set-summary").textContent =
        "Rated frames in the test set: " + data.frameCount;
    };

    const runReplay = async (body) => {
      const response = await fetch("/api/evaluation/replay/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const err = await response.json();
        document.getElementById("replay-comparison").replaceChildren(
          emptyState("Replay failed: " + (err.error ?? response.status)));
        return;
      }
      renderReplayComparison(await response.json());
    };

    document.getElementById("replay-live-prompt").addEventListener("click", () => {
      runReplay({ evaluator: "flash_lite", promptVersionId: "${GEMINI_PROMPT_VERSION_ID}" });
    });
    document.getElementById("replay-draft-prompt").addEventListener("click", () => {
      const draft = document.getElementById("draft-prompt").value.trim();
      if (!draft) {
        document.getElementById("replay-comparison").replaceChildren(emptyState("Enter a draft prompt first."));
        return;
      }
      runReplay({ evaluator: "flash_lite", draftPrompt: draft });
    });
    document.getElementById("replay-live-questions").addEventListener("click", () => {
      runReplay({ evaluator: "decision1" });
    });
    document.getElementById("replay-draft-questions").addEventListener("click", () => {
      const draft = document.getElementById("draft-questions").value.trim();
      if (!draft) {
        document.getElementById("replay-comparison").replaceChildren(emptyState("Enter draft questions first."));
        return;
      }
      let questions;
      try {
        questions = JSON.parse(draft);
      } catch {
        document.getElementById("replay-comparison").replaceChildren(emptyState("Draft questions are not valid JSON."));
        return;
      }
      runReplay({ evaluator: "decision1", draftQuestions: questions });
    });

    const EVALUATORS = [
      { key: "yolox", view: "yolox", name: "YOLOX" },
      { key: "flash_lite", view: "flashLite", name: "Flash-Lite" },
      { key: "decision1", view: "decision1", name: "Decision 1" },
    ];

    const markButtons = (evalKey, rating) => {
      const mark = rating ? rating.evaluators[evalKey] : undefined;
      const btn = (label, correct) => {
        const pressed = mark && mark.correct === correct ? ' aria-pressed="true"' : "";
        return "<button type=\\"button\\" data-eval-mark=\\"" + evalKey + "\\" data-correct=\\"" +
          (correct ? "1" : "0") + "\\"" + pressed + ">" + label + "</button>";
      };
      return "<div class=\\"marks\\">" + btn("✓", true) + btn("✗", false) + "</div>";
    };

    const evaluatorHtml = (name, view, evalKey, rating) => {
      if (view.error) {
        return "<div><strong>" + name + "</strong>: error</div>";
      }
      return "<div class=\\"answers\\"><strong>" + name + "</strong>" +
        "<div>waiting guest: " + yn(view.waitingGuest) + "</div>" +
        "<div>staff present: " + yn(view.staffPresent) + "</div>" +
        markButtons(evalKey, rating) + "</div>";
    };

    const wireMarkButtons = (cell) => {
      for (const button of cell.querySelectorAll("button[data-eval-mark]")) {
        button.addEventListener("click", () => {
          const key = button.getAttribute("data-eval-mark");
          for (const peer of cell.querySelectorAll('button[data-eval-mark="' + key + '"]')) {
            peer.removeAttribute("aria-pressed");
          }
          button.setAttribute("aria-pressed", "true");
          button.setAttribute("data-clicked", "");
        });
      }
    };

    // Stored marks belong to the stored truth.
    // When the truth changes, send only the marks that the rater clicked.
    const readEvaluatorMarks = (tr, onlyClicked) => {
      const out = {};
      for (const { key } of EVALUATORS) {
        const pressed = tr.querySelector('button[data-eval-mark="' + key + '"][aria-pressed="true"]' +
          (onlyClicked ? "[data-clicked]" : ""));
        if (pressed) {
          out[key] = { correct: pressed.getAttribute("data-correct") === "1" };
        }
      }
      return out;
    };

    const truthControls = (frame) => {
      const rating = frame.rating;
      const wg = rating ? rating.truth.waitingGuest : false;
      const sp = rating ? rating.truth.staffPresent : false;
      return "<div class=\\"truth\\">" +
        "<label><input type=\\"radio\\" name=\\"wg-" + frame.frameId + "\\" value=\\"1\\" " + (wg ? "checked" : "") + "> waiting guest yes</label>" +
        "<label><input type=\\"radio\\" name=\\"wg-" + frame.frameId + "\\" value=\\"0\\" " + (!wg ? "checked" : "") + "> waiting guest no</label>" +
        "<label><input type=\\"radio\\" name=\\"sp-" + frame.frameId + "\\" value=\\"1\\" " + (sp ? "checked" : "") + "> staff yes</label>" +
        "<label><input type=\\"radio\\" name=\\"sp-" + frame.frameId + "\\" value=\\"0\\" " + (!sp ? "checked" : "") + "> staff no</label>" +
        "<button type=\\"button\\" data-save=\\"" + frame.frameId + "\\">Save rating</button></div>";
    };

    const load = async () => {
      const params = new URLSearchParams();
      const from = document.getElementById("from-date").value;
      const to = document.getElementById("to-date").value;
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      if (document.getElementById("disagreement-only").checked) params.set("disagreement", "1");
      if (document.getElementById("rated-only").checked) params.set("rated", "1");
      if (document.getElementById("unrated-only").checked) params.set("unrated", "1");
      const response = await fetch("/api/evaluation/frames?" + params.toString());
      const frames = await response.json();
      rowsEl.replaceChildren();
      for (const frame of frames) {
        const tr = document.createElement("tr");
        if (frame.disagreement) tr.classList.add("disagreement");
        const photo = document.createElement("td");
        const img = document.createElement("img");
        img.className = "frame";
        img.alt = "";
        img.src = "/api/evaluation/frames/" + encodeURIComponent(frame.frameId) + "/photo.jpg";
        img.onerror = () => {
          photo.replaceChildren();
          photo.textContent = "No photo";
          photo.className = "no-photo";
        };
        photo.append(img);
        const time = document.createElement("td");
        time.textContent = new Date(frame.at).toISOString();
        const evaluatorCells = EVALUATORS.map(({ key, view, name }) => {
          const cell = document.createElement("td");
          cell.innerHTML = evaluatorHtml(name, frame.evaluators[view], key, frame.rating);
          wireMarkButtons(cell);
          return cell;
        });
        const truth = document.createElement("td");
        truth.innerHTML = truthControls(frame);
        truth.querySelector("button[data-save]").addEventListener("click", async () => {
          const waitingGuest = truth.querySelector('input[name="wg-' + frame.frameId + '"]:checked').value === "1";
          const staffPresent = truth.querySelector('input[name="sp-' + frame.frameId + '"]:checked').value === "1";
          const stored = frame.rating ? frame.rating.truth : undefined;
          const truthChanged = !stored || stored.waitingGuest !== waitingGuest || stored.staffPresent !== staffPresent;
          await fetch("/api/evaluation/frames/" + encodeURIComponent(frame.frameId) + "/rating", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              truth: { waitingGuest, staffPresent },
              evaluators: readEvaluatorMarks(tr, truthChanged),
            }),
          });
          await Promise.all([load(), loadScoreboard()]);
        });
        tr.append(photo, time, ...evaluatorCells, truth);
        rowsEl.append(tr);
      }
    };

    const refresh = () => Promise.all([load(), loadScoreboard(), loadTestSet()]).catch(() => {});
    document.getElementById("apply-filters").addEventListener("click", () => { refresh(); });
    refresh();
  </script>
</body>
</html>
`;
