export const settingsPageHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Reception settings</title>
  <style>
    :root { color-scheme: dark; --bg: #0f1419; --text: #f5f7fa; --muted: #a8b3c2; --border: #2d3748; }
    body { margin: 0; font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); line-height: 1.4; }
    main { max-width: 56rem; margin: 0 auto; padding: 1.5rem; display: grid; gap: 1.25rem; }
    h1 { margin: 0; font-size: 2rem; }
  fieldset { border: 1px solid var(--border); border-radius: 0.5rem; padding: 1rem; }
  label { display: block; margin: 0.5rem 0 0.2rem; color: var(--muted); font-size: 0.9rem; }
    input, textarea, select, button { font: inherit; }
    textarea { width: 100%; min-height: 6rem; }
    input[type="text"], input[type="password"], input[type="number"] { width: 100%; padding: 0.35rem; }
    button { padding: 0.5rem 1rem; cursor: pointer; margin-top: 0.75rem; }
    .meta { color: var(--muted); font-size: 0.95rem; }
    #status { min-height: 1.25rem; color: #fbbf24; }
    table { width: 100%; border-collapse: collapse; font-size: 0.95rem; }
    th, td { text-align: left; padding: 0.35rem; border-bottom: 1px solid var(--border); }
  </style>
</head>
<body>
  <main>
    <p><a href="/">← Reception dashboard</a></p>
    <h1>Alert settings</h1>
    <p class="meta" id="writable-hint">Loading…</p>
    <section id="login-panel" hidden>
      <fieldset>
        <legend>Admin login</legend>
        <label for="login-password">Password</label>
        <input type="password" id="login-password" autocomplete="current-password">
        <button type="button" id="login-btn">Log in</button>
      </fieldset>
    </section>
    <p id="status" aria-live="polite"></p>
    <fieldset>
      <legend>Live evaluator</legend>
      <label for="live-evaluator">Evaluator for alert decision</label>
      <select id="live-evaluator" disabled>
        <option value="flash_lite">Flash-Lite (zone crops)</option>
        <option value="decision1">Decision 1 (face-blurred frame)</option>
      </select>
    </fieldset>
    <fieldset>
      <legend>Flash-Lite prompt</legend>
      <p class="meta">Version id: <span id="prompt-version"></span></p>
      <label for="flash-prompt">Prompt text</label>
      <textarea id="flash-prompt" disabled></textarea>
    </fieldset>
    <fieldset>
      <legend>Decision 1 noul threshold</legend>
      <label for="noul-yes-min">Count as YES when noul is at or above</label>
      <input type="number" id="noul-yes-min" min="0.01" max="0.99" step="0.01" disabled>
    </fieldset>
    <fieldset>
      <legend>Decision 1 questions (JSON)</legend>
      <textarea id="questions-json" disabled></textarea>
    </fieldset>
    <fieldset id="save-panel" hidden>
      <legend>Save</legend>
      <label for="save-note">Note (optional)</label>
      <input type="text" id="save-note">
      <button type="button" id="save-btn">Save new version</button>
    </fieldset>
    <section>
      <h2>Versions</h2>
      <table>
        <thead><tr><th>Time</th><th>Id</th><th>Kind</th><th>Note</th><th></th></tr></thead>
        <tbody id="versions-body"></tbody>
      </table>
    </section>
  </main>
  <script>
    const byId = (id) => document.getElementById(id);
    const statusEl = byId("status");
    const setStatus = (text) => { statusEl.textContent = text; };
    let writable = false;
    let loggedIn = false;

    const setEditable = (on) => {
      for (const id of ["live-evaluator", "flash-prompt", "noul-yes-min", "questions-json"]) {
        byId(id).disabled = !on;
      }
      byId("save-panel").hidden = !on;
    };

    const loadPayload = (live) => {
      byId("live-evaluator").value = live.liveAlertEvaluator || "flash_lite";
      byId("flash-prompt").value = live.flashLitePrompt || "";
      byId("prompt-version").textContent = live.flashLitePromptVersionId || "";
      byId("noul-yes-min").value = String(live.thresholds?.noulYesMin ?? 0.5);
      byId("questions-json").value = JSON.stringify(live.decision1Questions || [], null, 2);
    };

    const renderVersions = (versions, liveId) => {
      const rows = versions.map((v) => {
        const tr = document.createElement("tr");
        const time = new Date(v.createdAt).toISOString();
        const note = v.note || (v.rollbackFrom ? "rollback from " + v.rollbackFrom : "");
        // The note is operator text. Put it in a text node so the browser does not parse it.
        for (const text of [time, v.id, v.kind, note]) {
          const td = document.createElement("td");
          td.textContent = text;
          tr.appendChild(td);
        }
        const cell = tr.appendChild(document.createElement("td"));
        if (writable && loggedIn && v.id !== liveId) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = "Rollback";
          btn.addEventListener("click", () => rollback(v.id));
          cell.appendChild(btn);
        } else if (v.id === liveId) {
          cell.textContent = "live";
        }
        return tr;
      });
      byId("versions-body").replaceChildren(...rows);
    };

    const collectSettings = () => ({
      liveAlertEvaluator: byId("live-evaluator").value,
      flashLitePrompt: byId("flash-prompt").value.trim(),
      thresholds: { noulYesMin: Number(byId("noul-yes-min").value) },
      decision1Questions: JSON.parse(byId("questions-json").value),
    });

    const refresh = () =>
      fetch("/api/operator-settings")
        .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
        .then((data) => {
          writable = data.writable === true;
          loggedIn = data.authenticated === true;
          byId("writable-hint").textContent = writable
            ? (loggedIn ? "Writes are enabled." : "Read-only until you log in.")
            : "Read-only: set AI_RECEPTION_DASHBOARD_ADMIN_PASSWORD on the server to enable writes.";
          byId("login-panel").hidden = !writable || loggedIn;
          setEditable(writable && loggedIn);
          loadPayload(data.live);
          renderVersions(data.versions || [], data.live?.liveVersionId);
        })
        .catch(() => setStatus("Could not load settings."));

    const rollback = (versionId) => {
      setStatus("Rolling back…");
      fetch("/api/operator-settings/rollback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ versionId }),
      }).then((r) => {
        if (!r.ok) { setStatus("Rollback failed (" + r.status + ")"); return; }
        setStatus("Rollback saved.");
        refresh();
      }).catch(() => setStatus("Rollback failed."));
    };

    byId("login-btn").addEventListener("click", () => {
      setStatus("");
      fetch("/api/operator-settings/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ password: byId("login-password").value }),
      }).then((r) => {
        if (r.status === 429) { setStatus("Too many failed tries. Wait one minute."); return; }
        if (!r.ok) { setStatus("Login failed."); return refresh(); }
        setStatus("Logged in.");
        return refresh();
      }).catch(() => setStatus("Login failed."));
    });

    byId("save-btn").addEventListener("click", () => {
      setStatus("Saving…");
      let settings;
      try { settings = collectSettings(); }
      catch (_e) { setStatus("Invalid questions JSON."); return; }
      fetch("/api/operator-settings/save", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ settings, note: byId("save-note").value || undefined }),
      }).then((r) => {
        if (r.status === 401) { setStatus("Session expired. Log in again."); refresh(); return; }
        if (r.status === 403) { setStatus("Writes disabled."); return; }
        if (!r.ok) { setStatus("Save failed (" + r.status + ")"); return; }
        setStatus("Saved.");
        refresh();
      }).catch(() => setStatus("Save failed."));
    });

    refresh();
  </script>
</body>
</html>
`;
