import {
  DASHBOARD_EVENT_TIME_ZONE,
  DASHBOARD_RECENT_LIMIT,
  formatEventTime,
  formatWaitMmSs,
  receptionStateUi,
  waitSecondsNow,
} from "./dashboardView.ts";

export const dashboardPageHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Reception</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f1419;
      --text: #f5f7fa;
      --muted: #a8b3c2;
      --border: #2d3748;
      --empty: #6b7280;
      --staff: #2563eb;
      --guest: #dc2626;
      --serving: #16a34a;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.35;
    }
    main {
      max-width: 72rem;
      margin: 0 auto;
      padding: clamp(1rem, 3vw, 2rem);
      display: grid;
      gap: clamp(1rem, 2.5vw, 1.75rem);
    }
    h1 {
      margin: 0;
      font-size: clamp(2rem, 6vw, 3.5rem);
      font-weight: 800;
      letter-spacing: 0.02em;
    }
    .grid-top {
      display: grid;
      gap: 1rem;
      grid-template-columns: 1fr;
    }
    @media (min-width: 900px) {
      .grid-top { grid-template-columns: 2fr 1fr; align-items: stretch; }
    }
    #state-tile {
      border-radius: 1rem;
      padding: clamp(1.25rem, 4vw, 2.5rem);
      min-height: 10rem;
      display: flex;
      flex-direction: column;
      justify-content: center;
      border: 3px solid var(--border);
      background: #1a202c;
    }
    #state-tile .state-label {
      font-size: clamp(2rem, 7vw, 4.5rem);
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    #state-tile .state-text {
      margin-top: 0.35em;
      font-size: clamp(1.25rem, 4vw, 2.25rem);
      font-weight: 600;
    }
    #state-tile.tile-grey { border-color: var(--empty); }
    #state-tile.tile-blue { border-color: var(--staff); background: #172554; }
    #state-tile.tile-red { border-color: var(--guest); background: #450a0a; }
    #state-tile.tile-green { border-color: var(--serving); background: #14532d; }
    #state-tile.pulse { animation: pulse 1.2s ease-in-out infinite; }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.82; }
    }
    .wait-panel {
      border: 2px solid var(--border);
      border-radius: 1rem;
      padding: 1.25rem;
      background: #1a202c;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
    }
    .wait-panel h2 {
      margin: 0 0 0.5rem;
      font-size: clamp(1rem, 2.5vw, 1.25rem);
      color: var(--muted);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }
    #wait-time {
      font-size: clamp(2.5rem, 10vw, 5rem);
      font-weight: 800;
      font-variant-numeric: tabular-nums;
    }
    section h2 {
      margin: 0 0 0.75rem;
      font-size: clamp(1.1rem, 3vw, 1.5rem);
      font-weight: 700;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: clamp(0.95rem, 2.5vw, 1.15rem);
    }
    th, td {
      text-align: left;
      padding: 0.5rem 0.35rem;
      border-bottom: 1px solid var(--border);
    }
    th { color: var(--muted); font-weight: 600; }
    td { font-variant-numeric: tabular-nums; }
    #connection-status {
      font-size: clamp(1rem, 2.5vw, 1.35rem);
      font-weight: 700;
      color: #fbbf24;
      min-height: 1.5em;
    }
    #connection-status.hidden { visibility: hidden; }
    .meta { color: var(--muted); font-size: clamp(0.95rem, 2.5vw, 1.1rem); }
    #labels-list {
      margin: 0;
      padding-left: 1.25rem;
      font-size: clamp(1rem, 2.5vw, 1.25rem);
    }
    #labels-list li { margin: 0.35rem 0; }
  </style>
</head>
<body>
  <main>
    <h1>Reception</h1>
    <p class="meta"><a href="/settings">Alert settings</a> · <a href="/evaluation">Evaluation frames</a></p>
    <p id="connection-status" class="hidden" aria-live="polite">Disconnected, retrying</p>
    <div class="grid-top">
      <div id="state-tile" class="tile-grey" aria-live="polite">
        <div class="state-label" id="state-code">EMPTY</div>
        <div class="state-text" id="state-text">Nobody at the desk</div>
      </div>
      <div class="wait-panel">
        <h2>Wait time</h2>
        <div id="wait-time">00:00</div>
      </div>
    </div>
    <section id="camera-status" aria-labelledby="camera-heading">
      <h2 id="camera-heading">Camera</h2>
      <p class="meta" id="camera-meta">No frame yet</p>
    </section>
    <section id="zone-labels" aria-labelledby="labels-heading">
      <h2 id="labels-heading">Zone labels</h2>
      <ul id="labels-list"><li>No labels yet</li></ul>
    </section>
    <section id="recent-events" aria-labelledby="events-heading">
      <h2 id="events-heading">Recent events</h2>
      <table>
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">Zone</th>
            <th scope="col">Change</th>
            <th scope="col">State</th>
          </tr>
        </thead>
        <tbody id="events-body"></tbody>
      </table>
    </section>
  </main>
  <script>
    const STATE_UI = ${JSON.stringify(receptionStateUi)};
    const EVENT_TZ = ${JSON.stringify(DASHBOARD_EVENT_TIME_ZONE)};
    const RECENT_LIMIT = ${DASHBOARD_RECENT_LIMIT};
    const formatWaitMmSs = ${formatWaitMmSs};
    const waitSecondsNow = ${waitSecondsNow};
    const formatEventTime = ${formatEventTime};

    const byId = (id) => document.getElementById(id);
    const tile = byId("state-tile");
    const waitEl = byId("wait-time");
    const connection = byId("connection-status");

    let latest = null;
    let receivedAt = 0;

    const renderWait = () => {
      const waiting = latest !== null && latest.state === "GUEST_WAITING";
      waitEl.textContent = formatWaitMmSs(
        waiting ? waitSecondsNow(latest.waitSeconds, receivedAt, performance.now()) : 0,
      );
    };

    const element = (tag, text) => {
      const node = document.createElement(tag);
      node.textContent = text;
      return node;
    };

    const renderLabels = (labels) => {
      const lines = labels.length === 0
        ? ["No labels yet"]
        : labels.map(
            (l) =>
              l.zone + ": " + l.persons + " person(s), confidence " +
              Math.round(l.confidence * 100) / 100,
          );
      byId("labels-list").replaceChildren(...lines.map((line) => element("li", line)));
    };

    const renderEvents = (recent) => {
      const rows = recent.slice(-RECENT_LIMIT).reverse().map((e) => {
        const row = document.createElement("tr");
        row.append(
          element("td", formatEventTime(e.at, EVENT_TZ)),
          element("td", e.zone),
          element("td", e.change),
          element("td", e.state),
        );
        return row;
      });
      byId("events-body").replaceChildren(...rows);
    };

    const applyState = (payload) => {
      const ui = STATE_UI[payload.state] || STATE_UI.EMPTY;
      tile.className = "tile-" + ui.colour + (ui.pulse ? " pulse" : "");
      byId("state-code").textContent = payload.state;
      byId("state-text").textContent = ui.label;
      byId("camera-meta").textContent = payload.lastFrameAt === null
        ? "No frame yet"
        : "Last frame: " + formatEventTime(payload.lastFrameAt, EVENT_TZ);
      renderLabels(payload.lastLabels);
      renderEvents(payload.recent);
      latest = payload;
      receivedAt = performance.now();
      renderWait();
    };

    setInterval(renderWait, 1000);

    const source = new EventSource("/events");
    source.addEventListener("state", (ev) => {
      connection.classList.add("hidden");
      try {
        applyState(JSON.parse(ev.data));
      } catch (_err) {
        /* ignore bad payload */
      }
    });
    source.onerror = () => {
      connection.classList.remove("hidden");
    };
  </script>
</body>
</html>
`;
