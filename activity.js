// Activity log: one timeline of everything on a case — conversations, court emails, documents, tasks, dates,
// time and invoices (attorneys only), discovery, team and case changes (stage, court status, court, attorney…).
// Read-only: it's built from the records themselves, so it can't drift from them.
const { q } = require("./db");
const access = require("./access");
const rt = require("./richtext");

const LAWYER = u => u.role !== "paralegal";
const FIELD = { stage: "Stage", status: "Court status", court: "Court", case_type: "Case type", style: "Case name", cause_no: "Cause #", attorney: "Lead attorney", next_setting: "Next setting", county: "County", filed_date: "Filed date" };
const KIND = { call: "Call", meeting: "Meeting", voicemail: "Voicemail", email: "Email", text: "Text", court: "Court / clerk", note: "Note to file" };
const clip = (s, n) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const d10 = d => d ? (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10) : "";
const mdy = d => { const s = d10(d); return /^\d{4}-\d\d-\d\d$/.test(s) ? `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(0, 4)}` : s; };
const AUD = ["case_team_added", "case_team_removed", "convo_edit", "convo_delete", "convo_restore", "case_close_override", "close_ready_dismissed", "document_shared", "document_deleted", "event_deleted", "task_deleted", "discovery_set_deleted", "link_made", "link_revoked", "court_email_linked", "court_email_unlinked", "case_merged"];
const SRC = "Court email or sync";   // a change no person made
const OPEN = { trust: "money in trust", invoices: "unpaid invoices", unbilled: "unbilled time or expenses", dates: "open deadlines or dates", tasks: "open to-dos" };   // close-out items (closeout.js), named without amounts
const hrs = m => (Math.round((+m || 0) / 6) / 10).toFixed(1) + " h";
const usd = n => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function build(user, caseId) {
  const pr = [+caseId || 0, user.firm_id]; const cond = access.caseCond(user, "c", pr);
  const c = (await q(`SELECT c.* FROM cases c WHERE c.id=$1 AND c.firm_id=$2 AND ${cond}`, pr)).rows[0];
  if (!c) return null;
  const F = user.firm_id, id = c.id, law = LAWYER(user);
  const none = { rows: [] }, safe = p => p.catch(e => { console.warn("[activity]", e.message); return none; });
  const [users, convos, gone, emails, docs, tasks, events, time, invoices, disc, changes, audits, moved] = await Promise.all([
    safe(q("SELECT id, name FROM users WHERE firm_id=$1", [F])),
    // deleted entries: firm admins only; an entry added through a co-counsel link carries that person's name (links.js)
    safe(q(`SELECT v.id, v.at, v.kind, v.with_name, v.direction, v.minutes, v.body, v.user_id, v.deleted_at, v.link_id, l.name AS link_name FROM case_convos v LEFT JOIN case_links l ON l.id=v.link_id
      WHERE v.case_id=$1 AND v.firm_id=$2 ${user.role === "admin" ? "" : "AND v.deleted_at IS NULL"} ORDER BY v.at DESC LIMIT 1000`, [id, F])),
    safe(q("SELECT id FROM case_convos WHERE case_id=$1 AND firm_id=$2 AND deleted_at IS NOT NULL", [id, F])),   // entries deleted now: their words and history stay with admins
    safe(q(`SELECT id, subject, from_addr, received_at FROM inbound_emails WHERE firm_id=$2 AND dismissed_at IS NULL AND NOT ($3 = ANY(COALESCE(unlinked_case_ids,'{}')))
        AND ($3 = ANY(matched_case_ids) OR ($1 = ANY(causes) AND (lower(parsed->>'county') = lower($4) OR user_id=$5)
          AND ${require("./courtlink").notWaitingElse(user, "inbound_emails", "$3::int", "$6::int")}))   -- not an email still waiting on an outsider's question (courtlink.notWaitingElse)
        ORDER BY received_at DESC LIMIT 500`,
      [String(c.cause_no).toUpperCase(), F, id, c.county || "", user.id, c.user_id])),
    safe(q("SELECT id, name, shared, uploaded_by, created_at FROM documents WHERE case_id=$1 AND firm_id=$2 ORDER BY id DESC LIMIT 500", [id, F])),
    safe(q("SELECT id, title, due_date, done, done_at, done_by, assignee, created_by, created_at FROM tasks WHERE case_id=$1 AND firm_id=$2 ORDER BY id DESC LIMIT 500", [id, F])),
    safe(q("SELECT id, kind, title, on_date, at_time, created_by, created_at FROM events WHERE case_id=$1 AND firm_id=$2 ORDER BY id DESC LIMIT 500", [id, F])),
    law ? safe(q("SELECT id, minutes, amount, description, user_id, created_at, invoice_id FROM time_entries WHERE case_id=$1 AND firm_id=$2 ORDER BY id DESC LIMIT 500", [id, F])) : none,
    law ? safe(q("SELECT id, number, total, status, created_at FROM invoices WHERE case_id=$1 AND firm_id=$2 ORDER BY id DESC LIMIT 200", [id, F])) : none,
    safe(q("SELECT id, title, response_title, created_by, created_at, sent_at, sent_to, sent_by FROM discovery_sets WHERE case_id=$1 AND firm_id=$2", [id, F])),
    safe(q("SELECT field, old_value, new_value, user_id, at FROM case_changes WHERE case_id=$1 ORDER BY at DESC LIMIT 500", [id])),
    // written to match the indexes on audit_log (db.js LATE_INDEXES)
    safe(q(`(SELECT action, detail, user_id, at FROM audit_log WHERE firm_id=$1 AND action IN (${AUD.map(a => `'${a}'`).join(",")}) AND COALESCE(detail->>'case', detail->>'case_id') = $2 ORDER BY at DESC LIMIT 500)
        UNION ALL (SELECT action, detail, user_id, at FROM audit_log WHERE firm_id=$1 AND action='case_added' AND detail->>'id' = $2 LIMIT 1)`, [F, String(id)])),
    // dates moved through the assistant (each one confirmed by the person)
    safe(q("SELECT item_kind, item_type, title, old_date, old_time, new_date, new_time, user_id, decided_at FROM assistant_proposals WHERE case_id=$1 AND firm_id=$2 AND status='applied' ORDER BY decided_at DESC LIMIT 500", [id, F])),
  ]);
  const nm = Object.fromEntries(users.rows.map(u => [u.id, u.name])), by = uid => uid ? nm[uid] || "Former user" : null;
  // the full wording of an edited or deleted conversation: firm leaders and the lead attorney only (it may have been on the wrong matter)
  const seeOld = access.firmDash(user) || c.user_id === user.id, admin = user.role === "admin";
  const hidden = new Set(gone.rows.map(r => r.id)), hide = cid => !admin && hidden.has(+cid);   // a deleted entry: only firm admins see its words, who and when
  const cvGo = cid => hide(cid) || !cid ? { sec: "talk" } : { sec: "talk", cv: +cid };
  const out = [], add = (cat, at, title, detail, who, go) => { if (at) out.push({ cat, at: new Date(at).toISOString(), title, detail: detail || "", by: who || null, go: go || null }); };

  for (const v of convos.rows) add("conversations", v.at, `${v.deleted_at ? "Deleted entry · " : ""}${KIND[v.kind] || "Conversation"}${v.direction === "in" ? " (incoming)" : v.direction === "out" ? " (outgoing)" : ""}${v.with_name ? " with " + v.with_name : ""}${v.minutes ? " · " + v.minutes + " min" : ""}`,
    clip(rt.toText(v.body || ""), 220) + (v.link_id ? " · via co-counsel link" : ""), v.link_id ? `${v.link_name || "Co-counsel"} (co-counsel link)` : by(v.user_id), { sec: "talk", cv: v.id });
  for (const e of emails.rows) add("court", e.received_at, clip(e.subject || "(no subject)", 200), e.from_addr ? "From " + clip(e.from_addr, 120) : "", SRC, { email: e.id });
  for (const d of docs.rows) add("documents", d.created_at, "Document added: " + clip(d.name, 160), "", by(d.uploaded_by), { doc: d.id });
  for (const t of tasks.rows) {
    add("tasks", t.created_at, "Task added: " + clip(t.title, 160), [t.due_date ? "Due " + mdy(t.due_date) : "", t.assignee ? "For " + by(t.assignee) : ""].filter(Boolean).join(" · "), by(t.created_by), { sec: "tasks" });
    if (t.done && t.done_at) add("tasks", t.done_at, "Task done: " + clip(t.title, 160), t.done_by ? "" : t.assignee ? "For " + by(t.assignee) : "", t.done_by ? by(t.done_by) : null, { sec: "tasks" });
  }
  for (const e of events.rows) add("dates", e.created_at, `${e.kind === "hearing" ? "Hearing" : e.kind === "deadline" ? "Deadline" : e.kind === "meeting" ? "Meeting" : "Date"} added: ${clip(e.title, 160)}`,
    "On " + mdy(e.on_date) + (e.at_time ? " " + e.at_time : ""), e.created_by ? by(e.created_by) : SRC, { sec: "dates" });
  for (const m of moved.rows) add(m.item_kind === "task" ? "tasks" : "dates", m.decided_at,
    `${m.item_kind === "task" ? "Task due date" : m.item_type === "hearing" ? "Hearing" : m.item_type === "deadline" ? "Deadline" : m.item_type === "meeting" ? "Meeting" : "Date"} moved: ${clip(m.title, 160)}`,
    `${m.old_date ? mdy(m.old_date) : "No due date"}${m.old_time ? " " + m.old_time : ""} → ${mdy(m.new_date)}${m.new_time ? " " + m.new_time : ""} · with the assistant, confirmed`, by(m.user_id), { sec: m.item_kind === "task" ? "tasks" : "dates" });
  for (const t of time.rows) add("billing", t.created_at, t.amount != null && !t.minutes ? `Expense / flat fee: ${usd(t.amount)}` : `Time: ${hrs(t.minutes)}`, clip(t.description, 200) + (t.invoice_id ? " · invoiced" : ""), by(t.user_id), { sec: "billing" });
  for (const i of invoices.rows) add("billing", i.created_at, `Invoice ${i.number}: ${usd(i.total)}`, "Status: " + i.status, null, { sec: "billing" });
  for (const s of disc.rows) {
    add("discovery", s.created_at, "Discovery requests added: " + clip(s.title, 160), "", by(s.created_by), { sec: "discovery" });
    if (s.sent_at) add("discovery", s.sent_at, "Responses served: " + clip(s.response_title || s.title, 160), s.sent_to ? "To " + clip(s.sent_to, 160) : "", by(s.sent_by), { sec: "discovery" });
  }
  for (const ch of changes.rows) {
    // a merged case's freed cause # is stored as MERGED-<id>-<cause>: shown as "(merged) <cause>" (courtlink.js)
    // a PRE- number (added before filing) reads "Not filed yet"; a county reads "Harris County"; a date reads 12/09/2026
    const v = x => ch.field === "attorney" ? (x ? by(+x) : "") : ch.field === "cause_no" && /^MERGED-\d+-/.test(String(x || "")) ? "(merged) " + String(x).replace(/^MERGED-\d+-/, "")
      : ch.field === "cause_no" && /^PRE-/i.test(String(x || "")) ? "Not filed yet" : ch.field === "county" && x ? x + " County" : ch.field === "filed_date" && x ? mdy(x) : x;
    add("changes", ch.at, `${FIELD[ch.field] || ch.field}: ${clip(v(ch.new_value), 140) || "cleared"}`, ch.old_value ? "Was " + clip(v(ch.old_value), 140) : "", ch.user_id ? by(ch.user_id) : SRC, null);
  }
  for (const a of audits.rows) {
    const d = a.detail || {};
    if (a.action === "case_added") add("changes", a.at, "Case added", "", by(a.user_id), null);
    else if (a.action === "case_team_added") add("changes", a.at, "Added to the case team: " + (by(+d.user) || ""), "", by(a.user_id), { sec: "people" });
    else if (a.action === "case_team_removed") add("changes", a.at, "Removed from the case team: " + (by(+d.user) || ""), "", by(a.user_id), { sec: "people" });
    else if (a.action === "convo_edit" || a.action === "convo_delete" || a.action === "convo_restore") {
      const b = d.before || {}, head = `${KIND[b.kind] || "Conversation"}${b.with_name ? " with " + b.with_name : ""}${b.at ? " on " + mdy(b.at) : ""}`;
      const words = b.body ? " — " + clip(rt.toText(b.body), 160) : "";
      // a deletion: "Conversation deleted by NAME" for everyone; what it said, with whom and when: firm admins only.
      // An entry that's deleted now: its edit / restore history keeps no details for anyone else either.
      if (a.action === "convo_delete") add("conversations", a.at, `Conversation deleted by ${by(a.user_id) || "—"}`, admin ? head + words : "", by(a.user_id), cvGo(d.convo_id));
      else if (a.action === "convo_restore") add("conversations", a.at, `Conversation restored by ${by(a.user_id) || "—"}`, hide(d.convo_id) ? "" : head, by(a.user_id), cvGo(d.convo_id));
      else add("conversations", a.at, "Conversation edited", hide(d.convo_id) ? "" : "Was: " + head + (seeOld ? words : ""), by(a.user_id), cvGo(d.convo_id));
    }
    else if (a.action === "case_close_override") add("changes", a.at, "Closed over open items", `Reason: ${clip(d.reason, 300)}${(d.open || []).length ? " · Still open: " + d.open.map(o => OPEN[o.key] || o.key).join(", ") : ""}`, by(a.user_id), { sec: "overview" });
    else if (a.action === "close_ready_dismissed") add("changes", a.at, "Ready-to-close flag dismissed", `Reason: ${clip(d.reason, 300)}${d.was ? " · Was: " + clip(d.was, 160) : ""}`, by(a.user_id), { sec: "overview" });
    else if (a.action === "document_shared") add("documents", a.at, `${d.shared ? "Shared with the client" : "No longer shared with the client"}: ${clip(d.name, 160)}`, "", by(a.user_id), null);
    else if (a.action === "document_deleted") add("documents", a.at, "Document deleted: " + clip(d.name || "", 160), "", by(a.user_id), null);
    else if (a.action === "event_deleted") add("dates", a.at, `${d.kind === "hearing" ? "Hearing" : d.kind === "deadline" ? "Deadline" : "Date"} removed: ${clip(d.title, 160)}`, d.on ? "Was on " + mdy(d.on) : "", by(a.user_id), null);
    else if (a.action === "task_deleted") add("tasks", a.at, "Task deleted: " + clip(d.title, 160), "", by(a.user_id), null);
    else if (a.action === "link_made") add("changes", a.at, d.kind === "client" ? `Client page link made${d.name ? " for " + clip(d.name, 120) : ""}${d.replaced ? " (the old one was turned off)" : ""}` : `Co-counsel link made for ${clip(d.name || "—", 120)}`, d.kind === "client" ? "" : d.role ? clip(d.role, 60) : "", by(a.user_id), { sec: "people" });
    else if (a.action === "link_revoked" && !d.replaced_by) add("changes", a.at, d.kind === "client" ? `Client page link turned off${d.name ? " for " + clip(d.name, 120) : ""}` : `Co-counsel link turned off: ${clip(d.name || "—", 120)}`, d.why ? "Why: " + clip(d.why, 120) : "", by(a.user_id), { sec: "people" });
    else if (a.action === "court_email_linked") add("court", a.at, d.created ? "New case made from a court email" : d.typed ? `${d.emails > 1 ? d.emails + " court emails" : "Court email"} linked when the cause # was typed in` : "Court email linked to this case", [clip(d.subject || "", 160), d.set_cause ? "Cause # set to " + d.cause_no : "", d.county_to ? `Moved from ${d.county_from} County to ${d.county_to} County` : "", d.moved ? "Moved from another case" : ""].filter(Boolean).join(" · "), by(a.user_id), d.email ? { email: +d.email } : null);
    else if (a.action === "court_email_unlinked") add("court", a.at, "Court email moved to another case", [clip(d.subject || "", 160), d.to_label ? "Now on " + clip(d.to_label, 120) : ""].filter(Boolean).join(" · "), by(a.user_id), d.to ? { case: +d.to } : null);
    else if (a.action === "case_merged") add("changes", a.at, d.dir === "out" ? `Merged into ${clip(d.label || "another case", 160)}` : `Case merged in: ${clip(d.label || "another case", 160)}`,
      d.dir === "out" ? "Everything on this case moved there; this case was closed and kept as a record." : clip(d.summary || "", 300), by(a.user_id), d.other ? { case: +d.other } : null);
    else if (a.action === "discovery_set_deleted") add("discovery", a.at, "Discovery draft deleted" + (d.title ? ": " + clip(d.title, 160) : ""), "", by(a.user_id), null);
  }
  if (!audits.rows.some(a => a.action === "case_added") && c.created_at) add("changes", c.created_at, "Case added", "", SRC, null);
  out.sort((a, b) => b.at.localeCompare(a.at));
  return out.slice(0, 2000);
}

function mount(app, { requireAuth, wrap }) {
  app.get("/api/cases/:id/activity", requireAuth, wrap(async (req, res) => {
    const items = await build(req.user, req.params.id);
    if (!items) return res.status(404).json({ error: "Case not found" });
    res.json({ items, billing: LAWYER(req.user) });
  }));
}
module.exports = { mount, _test: { build } };
