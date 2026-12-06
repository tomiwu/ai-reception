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

    const fmtPct = (value) => value === null || value === undefined ? "—" : (value * 100).toFixed(1) + "%";

    const fmtNum = (value, digits) => value === null || value === undefined ? "—" : Number(value).toFixed(digits);

    const metricsTable = (groups) => {
      if (!groups || groups.length === 0) {
        return "<p class=\\"empty-state\\">No rated rows in this window.</p>";
      }
      let html = "<table><thead><tr>" +
        "<th>Group</th><th>Rated rows</th><th>Accuracy</th><th>Missed waiting guests</th>" +
        "<th>False alerts</th><th>Latency p50</th><th>Latency p95</th><th>Calls / day</th><th>Cost / day (USD)</th>" +
        "</tr></thead><tbody>";
      for (const group of groups) {
        const m = group.metrics;
        if (m.empty) {
          html += "<tr><td>" + group.label + "</td><td colspan=\\"8\\" class=\\"empty-state\\">No rated rows</td></tr>";
          continue;
        }
        html += "<tr><td>" + group.label + "</td><td>" + m.ratedRows + "</td><td>" + fmtPct(m.accuracy) +
          "</td><td>" + m.missedWaitingGuests + "</td><td>" + m.falseAlerts + "</td><td>" + fmtNum(m.latencyP50Ms, 0) +
          " ms</td><td>" + fmtNum(m.latencyP95Ms, 0) + " ms</td><td>" + fmtNum(m.callsPerDay, 2) +
          "</td><td>" + fmtNum(m.costPerDayUsd, 4) + "</td></tr>";
      }
      return html + "</tbody></table>";
    };

    const renderScoreboard = (board) => {
      scoreboardEl.replaceChildren();
      for (const window of board.windows) {
        const section = document.createElement("section");
        const title = document.createElement("h2");
        title.textContent = windowTitle(window.window);
        section.append(title);
        if (window.empty) {
          const empty = document.createElement("p");
          empty.className = "empty-state";
          empty.textContent = "No rated rows in this window.";
          section.append(empty);
        } else {
          const byEval = document.createElement("div");
          const evalTitle = document.createElement("h3");
          evalTitle.textContent = "By evaluator";
          byEval.append(evalTitle);
          byEval.insertAdjacentHTML("beforeend", metricsTable(window.byEvaluator));
          const byVer = document.createElement("div");
          const verTitle = document.createElement("h3");
          verTitle.textContent = "By prompt or question version";
          byVer.append(verTitle);
          byVer.insertAdjacentHTML("beforeend", metricsTable(window.byVersion));
          section.append(byEval, byVer);
        }
        scoreboardEl.append(section);
      }
    };

    const loadScoreboard = async () => {
      const response = await fetch("/api/evaluation/scoreboard");
      renderScoreboard(await response.json());
    };

    const evaluatorHtml = (name, view) => {
      if (view.error) {
        return "<div><strong>" + name + "</strong>: error</div>";
      }
      return "<div class=\\"answers\\"><strong>" + name + "</strong>" +
        "<div>waiting guest: " + yn(view.waitingGuest) + "</div>" +
        "<div>staff present: " + yn(view.staffPresent) + "</div></div>";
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
        const yolox = document.createElement("td");
        yolox.innerHTML = evaluatorHtml("YOLOX", frame.evaluators.yolox);
        const flash = document.createElement("td");
        flash.innerHTML = evaluatorHtml("Flash-Lite", frame.evaluators.flashLite);
        const d1 = document.createElement("td");
        d1.innerHTML = evaluatorHtml("Decision 1", frame.evaluators.decision1);
        const truth = document.createElement("td");
        truth.innerHTML = truthControls(frame);
        truth.querySelector("button[data-save]").addEventListener("click", async () => {
          const waitingGuest = truth.querySelector('input[name="wg-' + frame.frameId + '"]:checked').value === "1";
          const staffPresent = truth.querySelector('input[name="sp-' + frame.frameId + '"]:checked').value === "1";
          await fetch("/api/evaluation/frames/" + encodeURIComponent(frame.frameId) + "/rating", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ truth: { waitingGuest, staffPresent } }),
          });
          await Promise.all([load(), loadScoreboard()]);
        });
        tr.append(photo, time, yolox, flash, d1, truth);
        rowsEl.append(tr);
      }
    };

    const refresh = () => Promise.all([load(), loadScoreboard()]).catch(() => {});
    document.getElementById("apply-filters").addEventListener("click", () => { refresh(); });
    refresh();
  </script>
</body>
</html>
`;
