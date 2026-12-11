// Court emails for a case added before filing (owner decision Dec 9, 2026).
// An attorney adds a case before it's filed (PRE- cause #) or before the first court email. When the court email arrives naming
// the real cause #, inbound.js used to create a second case. Now, when the notice's names look like one of the attorney's open
// cases with no court cause # yet, nothing is created: a "link suggestion" waits on Today ("is this one of your cases?") and the
// attorney links it (the case gets the cause #, the email and its hearings), makes a new case, or dismisses it.
// Also here: "Link to a case" on any court email (attach or move), the case page's "Link a court email", and Merge duplicate.
const { q, pool } = require("./db");
const access = require("./access");
const { COUNTIES } = require("./counties");
const rt = require("./richtext");

const LAWYER_ROLES = ["admin", "partner", "manager", "attorney"];
const courtHandler = u => !!u && (u.role === "admin" || !!u.court_handler);
const isPre = c => /^PRE-/i.test(String(c || "")) || !String(c || "").trim();
const up = s => String(s || "").trim().toUpperCase();
const lc = s => String(s || "").toLowerCase();
const countyOf = v => COUNTIES.find(x => x.toLowerCase() === String(v || "").trim().toLowerCase().replace(/\s+county$/, "")) || null;
// accent-insensitive search (Dec 9 review): "Pena" finds "Peña". translate() works on any Postgres (no extension needed).
const ACC = "áàâäãåéèêëíìîïóòôöõúùûüñçý", PLAIN = "aaaaaaeeeeiiiiooooouuuuncy";
// hyphens and spaces count the same ("munoz hernandez" finds "Muñoz-Hernández"; "c 1234" finds "C-1234")
const FOLD = col => `regexp_replace(translate(lower(COALESCE(${col},'')), '${ACC}-_', '${PLAIN}  '), '\\s+', ' ', 'g')`;
const fold = v => String(v || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[-_\s]+/g, " ").trim();
const shownCause = v => String(v || "").replace(/^MERGED-\d+-/, "");   // a merged case's cause # as the court gave it
const label = c => c ? `${c.style || "Untitled case"}${c.cause_no && !isPre(c.cause_no) ? " (" + shownCause(c.cause_no) + ")" : ""}` : "";
// ---------- cause #s typed by people (Dec 9 review) ----------
// One spelling for a typed cause #: trimmed, spaces squeezed, typographic dashes (– — − …) made "-", upper case. Court emails
// already store theirs upper case, so "c-1234-26-e" and "C-1234-26-E" are the same case.
const normCause = v => String(v ?? "").replace(/[‐-―−﹘﹣－]/g, "-").replace(/\s+/g, " ").trim().toUpperCase().slice(0, 100);
// a number that looks like the app's own not-filed (PRE-…) or merged (MERGED-…) marker, however it's dashed or spaced
const fakeCause = v => /^(PRE|MERGED)(-|\d|$)/.test(normCause(v).replace(/[\s_.]+/g, "-"));
// No unique index on upper(cause_no) (existing data may hold two spellings of one number, and the index build would then fail
// at start-up): instead every person-made write of a cause # takes this per-number lock inside its transaction, then checks.
// One lock order everywhere (Dec 9 final review): this per-number lock FIRST, then case rows, then questions (SKIP LOCKED). The
// key is the firm + number (not the county), so Link, a typed number and Add case on the same number always queue in one line.
const causeLock = (db, firmId, _county, cause) => db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`tcd-cause|${firmId}|${up(cause)}`]);
async function causeTaken(db, firmId, county, cause, notId = 0) {
  return (await db.query("SELECT id, style, cause_no, user_id, county, stage, merged_into FROM cases WHERE firm_id=$1 AND id<>$2 AND lower(county)=lower($3) AND upper(cause_no)=upper($4) LIMIT 1", [firmId, notId || 0, county, cause])).rows[0] || null;
}
// insert a case (cols / vals) under the lock; returns the row, or { taken } when the number is already on a case in that county
// user (the person adding it): their own court emails / Today questions waiting on this number come to the new case in the same
// transaction (attachForCause), and the court-email updates follow after COMMIT; linked = { emails, questions, sent_admin }
async function insertCase(firmId, county, cause, sqlText, vals, user = null) {
  const db = await pool.connect(); let rb, out, fresh = [];
  try { await db.query("BEGIN"); if (user) await db.query("SELECT set_config('tcd.uid', $1, true)", [String(user.id)]);
    await causeLock(db, firmId, county, cause);
    const t = await causeTaken(db, firmId, county, cause);
    if (t) { await db.query("ROLLBACK"); return { taken: t }; }
    const r = (await db.query(sqlText, vals)).rows[0] || null;
    if (!r) { await db.query("ROLLBACK"); return { taken: true }; }
    out = { row: r };
    if (user && !isPre(r.cause_no)) { const a = await attachForCause(db, user, r, r.cause_no, r.county); fresh = a.fresh;
      if (a.attached.length || a.questions || a.sent_admin) out.linked = { emails: a.attached.length, questions: a.questions, sent_admin: a.sent_admin, subject: String((a.attached[0] || {}).subject || "").slice(0, 200) }; }
    await db.query("COMMIT"); }
  catch (e) { await db.query("ROLLBACK").catch(x => { rb = x; }); throw e; }
  finally { db.release(rb); }
  if (fresh.length) await applyAfter(out.row, fresh).catch(e => console.warn("[courtlink] apply after add:", e.message));
  return out;
}
const err = (status, error, extra = {}) => Object.assign(new Error(error), { status, reply: { error, ...extra } });

// ---------- matching: simple normalized name overlap ----------
// Words that say nothing about who the parties are (v., et al., Inc., LLC, The, Estate of …).
const STOP = new Set(("v vs versus et al etal inc incorporated llc llp lp ltd pllc pc pa co corp corporation company companies the of and in re matter estate " +
  "a an as for on behalf next friend individually mr mrs ms dr jr sr ii iii iv dba aka fka na nka minor child children guardian ad litem " +
  "plaintiff plaintiffs defendant defendants petitioner petitioners respondent respondents applicant intervenor appellant appellee " +
  "texas state county city cause case no number court district deceased unknown heirs other others interest").split(/\s+/));
function nameTokens(s) {
  return new Set(String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z\s]+/g, " ")
    .split(/\s+/).filter(w => w.length >= 2 && !STOP.has(w)));
}
// one score per case: shared words; a case must share 2+ words, or 1 word that is more than half of the shorter name list
function scoreNames(noticeTok, caseTok) {
  const shared = [...noticeTok].filter(w => caseTok.has(w));
  if (!shared.length) return null;
  const ratio = shared.length / Math.min(noticeTok.size, caseTok.size);
  if (shared.length < 2 && ratio <= 0.5) return null;
  return { shared, score: shared.length + ratio };
}
// The decider's open cases with no court cause # yet whose style / people overlap the notice. decider = user id (their own
// cases: lead, team, works-with) or null (the firm's shared inbox with no attorney named: the whole firm).
async function candidates(firmId, deciderId, notice) {
  const nt = nameTokens(notice.style);
  if (!nt.size) return [];
  const p = [firmId]; let cond = "TRUE";
  if (deciderId) {
    const u = (await q("SELECT id, role, access, works_with FROM users WHERE id=$1 AND firm_id=$2", [deciderId, firmId])).rows[0];
    if (!u) return [];
    cond = access.ownCond(u, "c", p);
  }
  const rows = (await q(`SELECT c.id, c.style, c.county, c.cause_no,
      (SELECT string_agg(ct.name || ' ' || COALESCE(ct.company,''), ' ') FROM case_contacts cc JOIN contacts ct ON ct.id=cc.contact_id WHERE cc.case_id=c.id) AS names
    FROM cases c WHERE c.firm_id=$1 AND c.stage IS DISTINCT FROM 'Closed' AND c.merged_into IS NULL AND (c.cause_no ~* '^PRE-' OR btrim(c.cause_no) = '') AND ${cond}
    ORDER BY c.updated_at DESC NULLS LAST LIMIT 1000`, p)).rows;
  const out = [];
  for (const c of rows) {
    if (notice.county && c.county && lc(notice.county) !== lc(c.county)) continue;   // a county conflict: not the same case
    const m = scoreNames(nt, nameTokens(`${c.style || ""} ${c.names || ""}`));
    if (!m) continue;
    out.push({ id: c.id, score: Math.round((m.score + (notice.county && lc(notice.county) === lc(c.county) ? 0.5 : 0)) * 100) / 100, why: m.shared.slice(0, 6) });
  }
  return out.sort((a, b) => b.score - a.score || b.id - a.id).slice(0, 5);
}
// A question is per decider (Dec 9 review): another attorney's email for the same cause # never joins someone else's question
// (it is matched / created / asked on its own). who = user id, or null for the shared inbox with no attorney named.
async function pendingFor(firmId, cause, who) {
  return (await q("SELECT id FROM court_link_suggestions WHERE firm_id=$1 AND upper(cause_no)=$2 AND status='pending' AND user_id IS NOT DISTINCT FROM $3::int LIMIT 1", [firmId, up(cause), who || null])).rows[0]?.id || null;
}
// "Not a case email" sticks for that cause # and that decider: later emails for it go to Mail without a new question (and no
// case is made), until they tap "Ask me again" on the email
async function dismissedFor(firmId, cause, who) {
  return (await q("SELECT id FROM court_link_suggestions WHERE firm_id=$1 AND upper(cause_no)=$2 AND status='dismissed' AND user_id IS NOT DISTINCT FROM $3::int ORDER BY decided_at DESC NULLS LAST LIMIT 1", [firmId, up(cause), who || null])).rows[0]?.id || null;
}
async function suggestFor(firmId, who, emailId, n, cands) {
  // one waiting question per cause # per decider (unique index court_link_pending1): a second one at the same moment is dropped
  const r = await q(`INSERT INTO court_link_suggestions(firm_id, user_id, email_id, cause_no, county, court, style, next_setting, candidates) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
    [firmId, who || null, emailId, up(n.cause_no).slice(0, 60), n.county || null, String(n.court || "").slice(0, 200) || null, String(n.style || "").slice(0, 300) || null, String(n.next_setting || "").slice(0, 300) || null, JSON.stringify(cands || [])]);
  if (!r.rows[0]) return null;
  console.log(`[courtlink] firm ${firmId}: court email for ${up(n.cause_no)} looks like ${cands.length} case(s) added before filing — waiting for ${who ? "user " + who : "a firm admin"}`);
  return r.rows[0].id;
}

// ---------- who may see / decide ----------
// a suggestion this person decides: theirs; a firm admin: all of the firm's; the shared inbox's (no attorney named): admins / handlers
function sugCond(user, p, alias = "s") {
  if (user.role === "admin") return "TRUE";
  p.push(user.id); const me = "$" + p.length;
  return `(${alias}.user_id=${me}${courtHandler(user) ? ` OR ${alias}.user_id IS NULL` : ""})`;
}
// SQL: an email shows on a case by its cause # unless it is still waiting on a question that belongs to someone outside that
// case (neither its lead attorney nor on its team), so a cause # typed on one attorney's case never pulls in another's
// undecided email; the case's own people (and a firm admin) still see their own (Dec 9 final review). e = the emails' alias,
// cid / lead = SQL for the case's id and lead attorney.
function notWaitingElse(user, e, cid, lead) {
  if (user.role === "admin") return `(${cid} IS NULL OR ${lead} IS NULL OR TRUE)`;   // all; still names the parameters, so Postgres can type them
  return `NOT EXISTS (SELECT 1 FROM court_link_suggestions ps WHERE ps.email_id=${e}.id AND ps.status='pending' AND ps.user_id IS DISTINCT FROM ${lead}
    AND NOT EXISTS (SELECT 1 FROM case_team tt WHERE tt.case_id=${cid} AND tt.user_id=ps.user_id))`;
}
// court emails this person may read (same rule as GET /api/email-alerts/:id), plus emails behind a suggestion they decide
function emailCond(user, p, alias = "e") {
  p.push(user.id); const me = "$" + p.length; p.push(courtHandler(user)); const h = "$" + p.length;
  const sc = sugCond(user, p, "s");
  return `(${alias}.user_id=${me} OR (${h} AND ${alias}.shared AND ${alias}.user_id IS NULL)
    OR (${alias}.dismissed_at IS NULL AND EXISTS (SELECT 1 FROM cases c WHERE c.firm_id=${alias}.firm_id AND NOT (c.id = ANY(COALESCE(${alias}.unlinked_case_ids,'{}')))
      AND (c.id = ANY(${alias}.matched_case_ids) OR (upper(c.cause_no) = ANY(${alias}.causes) AND lower(${alias}.parsed->>'county') = lower(c.county)
        AND ${notWaitingElse(user, alias, "c.id", "c.user_id")})) AND ${access.caseCond(user, "c", p)}))
    OR EXISTS (SELECT 1 FROM court_link_suggestions s WHERE s.email_id=${alias}.id AND s.firm_id=${alias}.firm_id AND s.status='pending' AND ${sc}))`;
}
async function emailSeen(user, id) {
  if (!/^\d{1,12}$/.test(String(id))) return null;
  const p = [+id, user.firm_id];
  return (await q(`SELECT e.* FROM inbound_emails e WHERE e.id=$1 AND e.firm_id=$2 AND ${emailCond(user, p)}`, p)).rows[0] || null;
}
async function caseSeen(user, id, db = { query: (t, p) => q(t, p) }, lock = false) {
  if (!/^\d{1,9}$/.test(String(id))) return null;
  const p = [+id, user.firm_id];
  return (await db.query(`SELECT c.* FROM cases c WHERE c.id=$1 AND c.firm_id=$2 AND ${access.caseCond(user, "c", p)}${lock ? " FOR UPDATE" : ""}`, p)).rows[0] || null;
}
// what a court notice says (from a suggestion, or read from the email itself)
function noticeOf(e, s) {
  if (s) return { cause_no: up(s.cause_no), county: s.county, court: s.court, style: s.style };
  const p = e.parsed || {}, causes = e.causes || [];
  return { cause_no: up(p.cause_no || (causes.length === 1 ? causes[0] : "")), county: p.county || null, court: p.court_name || p.court || null, style: p.style || null };
}
// one short line about the email: what was filed (or the hearing) when the notice says, else its first words
const preview = (b, parsed) => { const p = parsed || {}; const f = p.filing_desc || p.filing_type;
  return (f ? "Filing: " + f + (p.next_setting ? " · " + String(p.next_setting).split(" – ")[0] : "") : String(b || "").replace(/\s+/g, " ").trim()).slice(0, 180); };

// ---------- attach court emails to a case (inside a transaction) ----------
// ids: emails to attach. Each gets the case in matched_case_ids (and loses it from unlinked_case_ids). An email still waiting in
// the shared inbox (no one assigned) goes to the case's attorney when they're an active attorney.
async function attach(db, firmId, c, ids) {
  if (!ids.length) return [];
  const owner = (await db.query(`SELECT id FROM users WHERE id=$1 AND active AND role = ANY($2)`, [c.user_id, LAWYER_ROLES])).rows[0]?.id || null;
  return (await db.query(`UPDATE inbound_emails SET matched_case_ids = array(SELECT DISTINCT x FROM unnest(COALESCE(matched_case_ids,'{}') || ARRAY[$3::int]) x),
      unlinked_case_ids = array_remove(COALESCE(unlinked_case_ids,'{}'), $3::int),
      routed = CASE WHEN user_id IS NULL AND $4::int IS NOT NULL THEN 'linked' ELSE routed END, user_id = COALESCE(user_id, $4::int)
    WHERE firm_id=$1 AND id = ANY($2::bigint[]) RETURNING id, kind, subject, body, html, from_addr, parsed, causes, received_at`, [firmId, ids, c.id, owner])).rows;
}
// after the transaction: the same updates the case would have had if the email had matched when it arrived (court-email alert,
// next setting, disposition, hearings from a court settings table on the calendar)
async function applyAfter(c, emails) {
  const inbound = require("./inbound");
  const u = (await q("SELECT id, firm_id, counties FROM users WHERE id=$1", [c.user_id])).rows[0] || { id: c.user_id, firm_id: c.firm_id, counties: [] };
  for (const e of emails.filter(x => x.kind === "research_alert").sort((a, b) => new Date(a.received_at) - new Date(b.received_at))) {
    try {
      const cur = (await q("SELECT id, upper(cause_no) c, next_setting FROM cases WHERE id=$1", [c.id])).rows[0]; if (!cur) return;
      if ((e.causes || []).includes(cur.c) || up((e.parsed || {}).cause_no) === cur.c) await inbound.applyNotice(cur, { parsed: e.parsed || {}, body: e.body || "", subject: e.subject || "", from: e.from_addr || "" });
      await inbound.applySettings({ id: u.id, firm_id: c.firm_id, counties: u.counties }, { from: e.from_addr, subject: e.subject, html: e.html, body: e.body }, { noCreate: true });
    } catch (x) { console.warn("[courtlink] apply:", x.message); }
  }
}

// ---------- link a court notice to a case ----------
// strict (Today card, Pick a different case, the case page's "Link a court email"): the case takes the notice's cause # when it
// has none yet (PRE-); a case with a different real cause # is refused ("It's a new case" instead), and so is a cause # that
// another case already has (merge them). Not strict ("Link to a case" on an email): the email is attached either way, and the
// cause # is filled in only when that's clean. move: the email leaves the other cases it's on (that this person can see).
// County (Dec 9 review): when the notice names a different county than the case, a strict link asks first ("move the case to
// <county> County?", code COUNTY_DIFFERS) and, once confirmed (moveCounty), moves the case there with the cause #; a plain attach
// never fills in a cause # across counties. dry: work out what would happen (for the confirm), change nothing.
async function link(req, { emailId, caseId, sugId = null, strict = true, move = false, moveCounty = false, dry = false, audit }) {
  const user = req.user, F = user.firm_id;
  const db = await pool.connect(); let res, attached = [], fresh = [], c;
  try {
    await db.query("BEGIN"); await db.query("SELECT set_config('tcd.uid', $1, true)", [String(user.id)]);
    // one lock order everywhere (Dec 9 final review): the per-number lock FIRST (read the number without locking anything),
    // then the question, then the case
    { const pre = sugId ? (await db.query("SELECT cause_no FROM court_link_suggestions WHERE id=$1 AND firm_id=$2", [+sugId || 0, F])).rows[0]
        : emailId && /^\d{1,12}$/.test(String(emailId)) ? (await db.query("SELECT parsed, causes FROM inbound_emails WHERE id=$1 AND firm_id=$2", [+emailId, F])).rows[0] : null;
      const no = pre ? (pre.cause_no || noticeOf(pre, null).cause_no) : "";
      if (no && !isPre(no) && !dry) await causeLock(db, F, null, no); }
    let s = null;
    if (sugId) {
      const p = [+sugId, F];
      s = (await db.query(`SELECT s.* FROM court_link_suggestions s WHERE s.id=$1 AND s.firm_id=$2 AND ${sugCond(user, p)} FOR UPDATE`, p)).rows[0];
      if (!s) throw err(404, "Not found");
      if (s.status !== "pending") throw err(409, "Someone already decided this one.");
      emailId = s.email_id;
    }
    const e = emailId ? await emailSeen(user, emailId) : null;
    if (!e && !s) throw err(404, "Email not found");
    c = await caseSeen(user, caseId, db, true);
    if (!c) throw err(404, "Case not found");
    if (c.merged_into) throw err(400, "That case was merged into another case. Link the email to that one.");
    if (strict && c.stage === "Closed") throw err(400, "That case is closed. A firm admin can reopen it first.");
    const n = noticeOf(e || {}, s), cause = n.cause_no;
    let setCause = false, same = !!cause && up(c.cause_no) === cause, countyTo = null;
    const countyDiff = !!(n.county && c.county && lc(n.county) !== lc(c.county));
    if (cause && !same) {
      if (isPre(c.cause_no)) {
        if (countyDiff && strict && !moveCounty && !dry) throw err(409, `The court email is from ${n.county} County, but this case is in ${c.county} County. Link it anyway and move the case to ${n.county} County?`, { code: "COUNTY_DIFFERS", from: c.county, to: n.county });
        if (!countyDiff || strict) {   // a plain attach never fills in a cause # from another county
          const newCounty = countyDiff ? n.county : c.county;
          const other = (await db.query("SELECT id, style, cause_no FROM cases WHERE firm_id=$1 AND upper(cause_no)=$2 AND id<>$3 AND lower(county) = lower($4) LIMIT 1", [F, cause, c.id, newCounty])).rows[0];
          if (other && strict) {
            // a case this person can't open: never name it. The question is closed as "taken" (not "not a case email", so later
            // questions still come) and waits for a firm admin, who sees both cases and can merge them (Dec 9 review).
            if (!(await caseSeen(user, other.id, db))) {
              const msg = `Another attorney's case already has cause # ${cause}. Ask a firm admin to merge.`;
              if (dry || !s) { if (dry) { await db.query("ROLLBACK"); return { dry: true, taken: true, message: msg, case_id: c.id, case_label: label(c) }; } throw err(409, msg, { code: "CAUSE_TAKEN_OTHER" }); }
              await db.query("UPDATE court_link_suggestions SET status='taken', case_id=$2, other_case_id=$3, decided_by=$4, decided_at=now() WHERE id=$1", [s.id, c.id, other.id, user.id]);
              await db.query("COMMIT");
              await audit(req, "court_link_taken", { suggestion: s.id, case: c.id, other: other.id, cause_no: cause });
              throw Object.assign(err(409, msg + " It's been sent to your firm admin.", { code: "CAUSE_TAKEN_OTHER", sent: true }), { committed: true });
            }
            throw err(409, `Cause # ${cause} is already on another case${other.style ? " (" + other.style + ")" : ""}. Open this case and use "Merge into another case" to combine them.`, { code: "CAUSE_TAKEN" });
          }
          if (!other) { setCause = true; if (countyDiff) countyTo = newCounty; }
        }
      } else if (strict) throw err(409, `This case already has cause # ${c.cause_no}. If the court email is about a different case, choose "It's a new case".`, { code: "CAUSE_DIFFERENT" });
    }
    if (setCause && !dry) {
      try {
        await db.query("SAVEPOINT sc");
        await db.query("UPDATE cases SET cause_no=$2, court=COALESCE(NULLIF(court,''),$3), style=COALESCE(NULLIF(style,''),$4), county=COALESCE($5, county), updated_at=now() WHERE id=$1", [c.id, cause, n.court || null, n.style || null, countyTo]);
      } catch (x) { if (x.code !== "23505") throw x; await db.query("ROLLBACK TO SAVEPOINT sc"); if (strict) throw err(409, `Cause # ${cause} is already on another case in ${countyTo || c.county} County. Use "Merge into another case" to combine them.`, { code: "CAUSE_TAKEN" }); setCause = false; countyTo = null; }
    }
    // which emails: this one, plus (once the case has the cause #) every stored court email naming it, from the same county or none named
    let ids = e ? [+e.id] : [];
    if (cause && (setCause || same)) {
      const co = countyTo || c.county;
      const more = (await db.query(`SELECT id FROM inbound_emails WHERE firm_id=$1 AND $2 = ANY(causes) AND (parsed->>'county' IS NULL OR lower(parsed->>'county') IN (lower($3), lower(COALESCE($4,$3)))) AND COALESCE(routed,'') <> 'duplicate'`, [F, cause, co, n.county])).rows.map(r => +r.id);
      ids = [...new Set([...ids, ...more])];
    }
    // move: off every other case it's on that this person can see
    let movedFrom = [];
    if (move && e) {
      const p = [F, e.id, c.id];
      movedFrom = (await db.query(`SELECT c.id, c.style, c.cause_no FROM cases c, inbound_emails e WHERE e.id=$2 AND c.firm_id=$1 AND c.id<>$3 AND NOT (c.id = ANY(COALESCE(e.unlinked_case_ids,'{}')))
        AND (c.id = ANY(e.matched_case_ids) OR (upper(c.cause_no) = ANY(e.causes) AND lower(e.parsed->>'county') = lower(c.county))) AND ${access.caseCond(user, "c", p)}`, p)).rows;
    }
    if (dry) {   // the confirm: what this link would do
      await db.query("ROLLBACK");
      return { dry: true, case_id: c.id, case_label: label(c), cause_set: setCause ? cause : null, county_change: countyTo ? { from: c.county, to: countyTo } : null, emails: ids.length, moved_from: movedFrom.map(x => ({ id: x.id, label: label(x) })) };
    }
    if (movedFrom.length) await db.query(`UPDATE inbound_emails SET matched_case_ids = array(SELECT x FROM unnest(COALESCE(matched_case_ids,'{}')) x WHERE NOT (x = ANY($2::int[]))),
        unlinked_case_ids = array(SELECT DISTINCT x FROM unnest(COALESCE(unlinked_case_ids,'{}') || $2::int[]) x) WHERE id=$1`, [e.id, movedFrom.map(x => x.id)]);
    // only emails this link newly puts on the case get the court-email updates (one already on it was applied when it arrived)
    const had = new Set((await db.query(`SELECT id FROM inbound_emails WHERE id = ANY($1::bigint[]) AND ($2 = ANY(COALESCE(matched_case_ids,'{}')) OR ($3::boolean AND $4 = ANY(causes)))`, [ids, c.id, same, cause || ""])).rows.map(r => +r.id));
    attached = await attach(db, F, c, ids);
    fresh = attached.filter(x => !had.has(+x.id));
    // every decision still waiting on this cause # (or on this email) is settled by this link
    const sp = [F, c.id, user.id, cause || "", e ? +e.id : 0, s ? s.id : 0, setCause || same];
    await db.query(`UPDATE court_link_suggestions SET status='linked', case_id=$2, decided_by=$3, decided_at=now() WHERE firm_id=$1 AND status='pending'
      AND (id=$6::int OR email_id=$5::bigint OR ($7::boolean AND upper(cause_no)=$4::text))`, sp);
    await db.query("COMMIT");
    res = { ok: true, case_id: c.id, cause_set: setCause ? cause : null, county_moved: countyTo, emails: attached.length, applied: fresh.length, moved_from: movedFrom.map(x => x.id) };
    const subj = (e || attached[0] || {}).subject || "";
    await audit(req, "court_email_linked", { case: c.id, email: e ? +e.id : null, suggestion: s ? s.id : null, cause_no: cause || null, set_cause: setCause, county_from: countyTo ? c.county : undefined, county_to: countyTo || undefined, emails: attached.length, subject: String(subj).slice(0, 200), moved: movedFrom.length > 0 });
    for (const m of movedFrom) await audit(req, "court_email_unlinked", { case: m.id, email: +e.id, to: c.id, to_label: label(c), subject: String(e.subject || "").slice(0, 200) });
  } catch (x) { await db.query("ROLLBACK").catch(() => {}); throw x; }
  finally { db.release(); }
  await applyAfter(c, fresh);
  return res;
}

// ---------- a cause # typed on the case page (owner decision Dec 9, 2026: "Need to edit by the atty") ----------
// The case was just given a real cause # (or moved county) by a person, inside the caller's transaction (db). The same attach
// as Link, limited to what this person may decide (Dec 9 review): the stored court emails naming that cause # from the case's
// county (or naming no county) that they can already read (their own mailbox; the shared inbox when they handle court notices;
// a firm admin: any of the firm's), except one this case was moved off; and their own questions waiting on that cause # (a firm
// admin: everyone's). Another attorney's question for that number stays open on their Today and goes to a firm admin as a
// "taken" card (this case already has the cause #, theirs looks like it), so nobody's email is moved off without them.
// After COMMIT the caller runs applyAfter(c, fresh).
async function attachForCause(db, user, c, cause, county) {
  const F = user.firm_id; cause = up(cause);
  if (!cause || isPre(cause)) return { attached: [], fresh: [], questions: 0, sent_admin: 0 };
  const admin = user.role === "admin", p = [F, cause, county, c.id];
  let mine = "TRUE";
  if (!admin) { p.push(user.id, courtHandler(user)); mine = `(e.user_id=$5 OR ($6 AND e.shared AND e.user_id IS NULL))`; }
  const ids = (await db.query(`SELECT e.id FROM inbound_emails e WHERE e.firm_id=$1 AND $2 = ANY(e.causes) AND (e.parsed->>'county' IS NULL OR lower(e.parsed->>'county') = lower($3))
      AND COALESCE(e.routed,'') <> 'duplicate' AND NOT ($4::int = ANY(COALESCE(e.unlinked_case_ids,'{}'))) AND ${mine}`, p)).rows.map(r => +r.id);
  const had = new Set(ids.length ? (await db.query("SELECT id FROM inbound_emails WHERE id = ANY($1::bigint[]) AND $2::int = ANY(COALESCE(matched_case_ids,'{}'))", [ids, c.id])).rows.map(r => +r.id) : []);
  const attached = await attach(db, F, c, ids);
  const sp = [F, c.id, user.id, cause, county];
  // the questions are locked SKIP LOCKED: one someone is answering right now is theirs to settle (no waiting, no deadlock)
  const qs = await db.query(`UPDATE court_link_suggestions SET status='linked', case_id=$2, decided_by=$3, decided_at=now() WHERE id IN (SELECT s.id FROM court_link_suggestions s WHERE s.firm_id=$1 AND s.status='pending'
      AND upper(s.cause_no)=$4 AND (s.county IS NULL OR lower(s.county) = lower($5)) AND ${sugCond(user, sp, "s")} FOR UPDATE SKIP LOCKED) AND status='pending'`, sp);
  // the questions left: other people's. Each stays pending for them; a firm admin gets a card naming both cases (the case it
  // looks like, from the question's likely matches, and this case), once per pair
  let sent = 0;
  const others = (await db.query(`SELECT * FROM court_link_suggestions WHERE firm_id=$1 AND status='pending' AND upper(cause_no)=$2 AND (county IS NULL OR lower(county) = lower($3)) FOR UPDATE SKIP LOCKED`, [F, cause, county])).rows;
  for (const o of others) {
    const ids2 = (o.candidates || []).map(x => +x.id).filter(Boolean);
    const a = ids2.length ? (await db.query(`SELECT id FROM cases WHERE id = ANY($1::int[]) AND firm_id=$2 AND id<>$3 AND merged_into IS NULL AND stage IS DISTINCT FROM 'Closed' AND (cause_no ~* '^PRE-' OR btrim(cause_no)='')
        ORDER BY array_position($1::int[], id) LIMIT 1`, [ids2, F, c.id])).rows[0] : null;
    if (!a) continue;
    if ((await db.query("SELECT 1 FROM court_link_suggestions WHERE firm_id=$1 AND status='taken' AND case_id=$2 AND other_case_id=$3", [F, a.id, c.id])).rowCount) continue;
    await db.query(`INSERT INTO court_link_suggestions(firm_id, user_id, email_id, cause_no, county, court, style, next_setting, candidates, status, case_id, other_case_id, decided_by, decided_at, via)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'taken',$10,$11,$12,now(),'typed')`, [F, o.user_id, o.email_id, o.cause_no, o.county, o.court, o.style, o.next_setting, JSON.stringify(o.candidates || []), a.id, c.id, user.id]);
    sent++;
  }
  return { attached, fresh: attached.filter(x => !had.has(+x.id)), questions: qs.rowCount, sent_admin: sent };
}

// ---------- "It's a new case": exactly as the old path would have made it ----------
async function makeNew(req, sugId, body, audit) {
  const user = req.user, F = user.firm_id;
  const db = await pool.connect(); let res, attached = [], c, made = false;
  try {
    await db.query("BEGIN"); await db.query("SELECT set_config('tcd.uid', $1, true)", [String(user.id)]);
    const p = [+sugId, F];
    const s = (await db.query(`SELECT s.* FROM court_link_suggestions s WHERE s.id=$1 AND s.firm_id=$2 AND ${sugCond(user, p)} FOR UPDATE`, p)).rows[0];
    if (!s) throw err(404, "Not found");
    if (s.status !== "pending") throw err(409, "Someone already decided this one.");
    // the case's attorney (Dec 9 review): the one the notice was for when they're an active attorney; else the person deciding
    // when they're an active attorney; a firm admin may pick any active attorney (body.attorney)
    const activeLawyer = async id => id && (await db.query("SELECT id FROM users WHERE id=$1 AND firm_id=$2 AND active AND role = ANY($3)", [id, F, LAWYER_ROLES])).rows[0];
    let owner = null;
    if (body.attorney && user.role === "admin") { owner = await activeLawyer(+body.attorney); if (!owner) throw err(400, "Pick an attorney who still works here.", { code: "NEED_ATTORNEY" }); }
    else owner = (await activeLawyer(s.user_id)) || (await activeLawyer(user.id));
    if (!owner) throw err(400, user.role === "admin" ? "Pick the attorney for this case." : "This needs an attorney. Ask your firm admin to make the case.", { code: "NEED_ATTORNEY" });
    // never a case with no name and no county: ask for them (the notice may not say)
    const county = s.county || countyOf(body.county);
    if (!county) throw err(400, "The court email doesn't name the county. Pick the county.", { code: "NEED_COUNTY" });
    const style = s.style || String(body.style || "").trim().slice(0, 300) || null;
    if (!style) throw err(400, "The court email doesn't name the parties. Type the case name.", { code: "NEED_NAME" });
    const e = s.email_id ? (await db.query("SELECT * FROM inbound_emails WHERE id=$1 AND firm_id=$2", [s.email_id, F])).rows[0] : null;
    const ins = await db.query(`INSERT INTO cases(firm_id,user_id,county,cause_no,court,style,status,next_setting,source,tracked,watch_dates)
      VALUES($1,$2,$3,$4,$5,$6,'Active',$7,'email',true,true) ON CONFLICT DO NOTHING RETURNING *`, [F, owner.id, county, up(s.cause_no), s.court, style, s.next_setting]);
    c = ins.rows[0];
    if (c) { made = true; await db.query("UPDATE cases SET filing_alert=$2, filing_alert_at=now() WHERE id=$1", [c.id, `New case added from court email: ${(e && e.subject) || "Court update"}`.slice(0, 600)]); }
    else { c = (await db.query(`SELECT c.* FROM cases c WHERE c.firm_id=$1 AND c.county=$2 AND upper(c.cause_no)=$3`, [F, county, up(s.cause_no)])).rows[0];
      if (!c || !(await caseSeen(user, c.id, db))) throw err(409, "That cause # is already on a case in your firm."); }
    const ids = (await db.query(`SELECT id FROM inbound_emails WHERE firm_id=$1 AND $2 = ANY(causes) AND (parsed->>'county' IS NULL OR lower(parsed->>'county') = lower($3)) AND COALESCE(routed,'') <> 'duplicate'`, [F, up(s.cause_no), county])).rows.map(r => +r.id);
    if (e && !ids.includes(+e.id)) ids.push(+e.id);
    const had = new Set((await db.query(`SELECT id FROM inbound_emails WHERE id = ANY($1::bigint[]) AND $2 = ANY(COALESCE(matched_case_ids,'{}'))`, [ids, c.id])).rows.map(r => +r.id));
    attached = (await attach(db, F, c, ids)).filter(x => !had.has(+x.id));
    await db.query(`UPDATE court_link_suggestions SET status='new', case_id=$2, decided_by=$3, decided_at=now() WHERE firm_id=$1 AND status='pending' AND (id=$4 OR upper(cause_no)=$5)`, [F, c.id, user.id, s.id, up(s.cause_no)]);
    await db.query("COMMIT");
    res = { ok: true, case_id: c.id, created: made };
    if (made) await audit(req, "case_added", { id: c.id, county, cause_no: c.cause_no, from: "court email" });
    await audit(req, "court_email_linked", { case: c.id, email: e ? e.id : null, suggestion: s.id, cause_no: c.cause_no, created: made, emails: attached.length, subject: String((e && e.subject) || "").slice(0, 200) });
  } catch (x) { await db.query("ROLLBACK").catch(() => {}); throw x; }
  finally { db.release(); }
  if (made) require("./practice").onCaseCreated({ ...c }, c.user_id).catch(() => {});
  await applyAfter(c, attached);
  return res;
}

// ---------- merge a duplicate case into another ----------
// Everything moves to the target; the source is kept, Closed, emptied and pointing at the target (closed_why "Merged into …"),
// so nothing is ever destroyed and the Activity log of both cases says what happened. Admin or the source's lead attorney.
const MOVE = [["tasks", "To-dos"], ["events", "Dates"], ["documents", "Documents"], ["case_convos", "Conversations"], ["discovery_sets", "Discovery"],
  ["time_entries", "Time entries", true], ["invoices", "Invoices", true], ["trust_tx", "Trust entries", true], ["analyses", "Case-law analyses"], ["saved_research", "Saved research"],
  ["case_changes", "Change history"], ["assistant_threads", "Assistant chats"], ["assistant_proposals", "Assistant date moves"]];
async function mergeCheck(user, srcId, tgtId, db) {
  const src = await caseSeen(user, srcId, db || undefined), tgt = await caseSeen(user, tgtId, db || undefined);
  if (!src) throw err(404, "Case not found");
  if (!tgt) throw err(404, "Pick a case you can open.");
  if (src.id === tgt.id) throw err(400, "A case can't be merged into itself.");
  if (user.role !== "admin" && src.user_id !== user.id) throw err(403, "Only a firm admin or this case's lead attorney can merge it.");
  if (src.stage === "Closed" || tgt.stage === "Closed") throw err(400, "Closed cases can't be merged. A firm admin can reopen it first.");
  if (src.merged_into || tgt.merged_into) throw err(400, "That case was already merged.");
  const causeMoves = !isPre(src.cause_no) && isPre(tgt.cause_no);
  // the court's cause # belongs to its county. The case it moves to has no court cause # yet, so its county was the attorney's
  // guess: it moves to the court's county with the number (Dec 11, 2026 — Steve: a Harris case not filed yet couldn't take the
  // Bexar cause # the court email brought; Merge refused both ways). The merge preview says so before anything moves.
  const countyMoves = causeMoves && lc(src.county) !== lc(tgt.county);
  if (causeMoves) { const o = (await (db || { query: q }).query("SELECT 1 FROM cases WHERE firm_id=$1 AND lower(county)=lower($2) AND upper(cause_no)=$3 AND id NOT IN ($4,$5)", [user.firm_id, src.county, up(src.cause_no), src.id, tgt.id])).rowCount;
    if (o) throw err(409, `Another case in ${src.county} County already has cause # ${src.cause_no}.`); }
  return { src, tgt, causeMoves, countyMoves };
}
async function mergePreview(user, srcId, tgtId) {
  const { src, tgt, causeMoves, countyMoves } = await mergeCheck(user, srcId, tgtId, null);
  const law = user.role !== "paralegal", items = [];
  for (const [t, name, money] of MOVE) { if (money && !law) continue; const n = (await q(`SELECT count(*)::int n FROM ${t} WHERE case_id=$1`, [src.id])).rows[0].n; if (n) items.push({ name, n }); }
  const people = (await q("SELECT count(*)::int n FROM case_contacts WHERE case_id=$1", [src.id])).rows[0].n; if (people) items.push({ name: "People", n: people });
  // the same emails the merge moves (and the case page shows): not one still waiting on an outsider's question (Dec 9 final review)
  const emails = (await q(`SELECT count(*)::int n FROM inbound_emails e WHERE e.firm_id=$1 AND NOT ($2 = ANY(COALESCE(e.unlinked_case_ids,'{}'))) AND ($2 = ANY(e.matched_case_ids) OR (upper($3) = ANY(e.causes) AND lower(e.parsed->>'county') = lower($4)
      AND ${notWaitingElse(user, "e", "$2::int", "$5::int")}))`, [user.firm_id, src.id, src.cause_no, src.county, src.user_id])).rows[0].n;
  if (emails) items.push({ name: "Court emails", n: emails });
  const links = (await q("SELECT count(*)::int n FROM case_links WHERE case_id=$1 AND revoked_at IS NULL", [src.id])).rows[0].n;
  return { source: { id: src.id, label: label(src), cause_no: isPre(src.cause_no) ? null : src.cause_no }, target: { id: tgt.id, label: label(tgt), cause_no: isPre(tgt.cause_no) ? null : tgt.cause_no },
    items, cause_moves: causeMoves ? src.cause_no : null, county_moves: countyMoves ? { from: tgt.county, to: src.county } : null, links_off: links, notes: !!String(src.notes || "").trim() };
}
async function merge(req, srcId, tgtId, audit) {
  const user = req.user, F = user.firm_id;
  const db = await pool.connect(); let out;
  try {
    await db.query("BEGIN"); await db.query("SELECT set_config('tcd.uid', $1, true)", [String(user.id)]);
    // lock both, lower id first (two merges at once can't deadlock)
    await db.query("SELECT id FROM cases WHERE id = ANY($1::int[]) AND firm_id=$2 ORDER BY id FOR UPDATE", [[+srcId || 0, +tgtId || 0], F]);
    const { src, tgt, causeMoves, countyMoves } = await mergeCheck(user, srcId, tgtId, db);
    const moved = {};
    for (const [t, name] of MOVE) { const r = await db.query(`UPDATE ${t} SET case_id=$2 WHERE case_id=$1`, [src.id, tgt.id]); if (r.rowCount) moved[name] = r.rowCount; }
    // people and team: dedupe; the source's lead attorney joins the target's team so they keep seeing their work
    const ppl = await db.query("INSERT INTO case_contacts(case_id, contact_id, role) SELECT $2, contact_id, role FROM case_contacts WHERE case_id=$1 ON CONFLICT DO NOTHING", [src.id, tgt.id]);
    await db.query("DELETE FROM case_contacts WHERE case_id=$1", [src.id]); if (ppl.rowCount) moved.People = ppl.rowCount;
    await db.query("INSERT INTO case_team(case_id, user_id, added_by) SELECT $2, user_id, $3 FROM case_team WHERE case_id=$1 ON CONFLICT DO NOTHING", [src.id, tgt.id, user.id]);
    if (src.user_id && src.user_id !== tgt.user_id) await db.query("INSERT INTO case_team(case_id, user_id, added_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [tgt.id, src.user_id, user.id]);
    await db.query("DELETE FROM case_team WHERE case_id=$1", [src.id]);
    // court emails: onto the target, off the source (also the ones that only matched by cause #)
    const em = await db.query(`UPDATE inbound_emails e SET matched_case_ids = array(SELECT DISTINCT x FROM unnest(array_remove(COALESCE(e.matched_case_ids,'{}'), $2::int) || ARRAY[$3::int]) x),
        unlinked_case_ids = array(SELECT DISTINCT x FROM unnest(array_remove(COALESCE(e.unlinked_case_ids,'{}'), $3::int) || ARRAY[$2::int]) x)
      WHERE e.firm_id=$1 AND NOT ($2 = ANY(COALESCE(e.unlinked_case_ids,'{}'))) AND ($2 = ANY(e.matched_case_ids) OR (upper($4) = ANY(e.causes) AND lower(e.parsed->>'county') = lower($5)
        AND ${notWaitingElse(user, "e", "$2::int", "$6::int")}))`, [F, src.id, tgt.id, src.cause_no, src.county, src.user_id]);   // as the preview counted
    if (em.rowCount) moved["Court emails"] = em.rowCount;
    await db.query("UPDATE court_link_suggestions SET case_id=$2 WHERE case_id=$1", [src.id, tgt.id]);
    // cases merged into the source earlier now point at the target (and say so)
    await db.query("UPDATE cases SET merged_into=$2, closed_why=left(COALESCE(closed_why,'') || ' → then into ' || $4, 600) WHERE merged_into=$1 AND firm_id=$3", [src.id, tgt.id, F, label(tgt)]);
    // client / co-counsel links on the source stop working (their pages were about that case)
    const off = (await db.query("UPDATE case_links SET revoked_at=now(), revoked_by=$2 WHERE case_id=$1 AND revoked_at IS NULL RETURNING id, kind, name", [src.id, user.id])).rows;
    // the target keeps its own details and takes what it lacks; the court's cause # moves over when the target had none yet
    const when = new Date().toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", year: "numeric" });
    const esc = s => String(s ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
    // notes as clean Word-style HTML: typed (plain-text) notes become paragraphs
    const html = v => { const t = String(v || "").trim(); if (!t) return ""; return rt.isRich(t) ? rt.cleanNotes(t) : t.split(/\n{2,}/).map(par => `<p>${esc(par).replace(/\n/g, "<br>")}</p>`).join(""); };
    const notes = String(src.notes || "").trim() ? `${html(tgt.notes)}<p><b>Merged from ${esc(label(src))} on ${esc(when)} by ${esc(user.name)}</b></p>${html(src.notes)}` : tgt.notes;
    if (causeMoves) await db.query("UPDATE cases SET cause_no=$2 WHERE id=$1", [src.id, `MERGED-${src.id}-${src.cause_no}`.slice(0, 500)]);
    if (countyMoves) await db.query("UPDATE cases SET county=$2 WHERE id=$1", [tgt.id, src.county]);   // logged in case_changes by the trigger
    await db.query(`UPDATE cases t SET notes=$3, cause_no=CASE WHEN $4 THEN $5 ELSE t.cause_no END,
        court=COALESCE(NULLIF(t.court,''), $6), style=COALESCE(NULLIF(t.style,''), $7), filed_date=COALESCE(t.filed_date, $8), case_type=COALESCE(NULLIF(t.case_type,''), $9),
        status=COALESCE(NULLIF(t.status,''), $10), next_setting=COALESCE(NULLIF(t.next_setting,''), $11), issues=COALESCE(NULLIF(t.issues,''), $12),
        watch_dates = t.watch_dates OR COALESCE($13,false), tracked = t.tracked OR COALESCE($14,false),
        filing_alert=COALESCE(t.filing_alert, $15), filing_alert_at=COALESCE(t.filing_alert_at, $16), date_alert=COALESCE(t.date_alert, $17), date_alert_at=COALESCE(t.date_alert_at, $18), updated_at=now()
      WHERE t.id=$1 AND t.firm_id=$2`, [tgt.id, F, notes, causeMoves, src.cause_no, src.court, src.style, src.filed_date, src.case_type, src.status, src.next_setting, src.issues,
      src.watch_dates, src.tracked, src.filing_alert, src.filing_alert_at, src.date_alert, src.date_alert_at]);
    const tl = label({ ...tgt, cause_no: causeMoves ? src.cause_no : tgt.cause_no, style: tgt.style || src.style });
    // the source: Closed (a special, audited close: the firm admin or the lead attorney), emptied, pointing at the target
    await db.query(`UPDATE cases SET stage='Closed', closed_why=$2, merged_into=$3, notes=NULL, tracked=false, watch_dates=false, law_watch=false,
        filing_alert=NULL, date_alert=NULL, law_alert=NULL, close_ready_at=NULL, close_ready_why=NULL, updated_at=now() WHERE id=$1`,
      [src.id, `Merged into ${tl} by ${user.name}`.slice(0, 600), tgt.id]);
    await db.query("COMMIT");
    const summary = Object.entries(moved).map(([k, v]) => `${k}: ${v}`).join(", ");
    out = { ok: true, target_id: tgt.id, moved, cause_moved: causeMoves ? src.cause_no : null, links_off: off.length };
    await audit(req, "case_merged", { case: src.id, dir: "out", other: tgt.id, label: tl, summary });
    await audit(req, "case_merged", { case: tgt.id, dir: "in", other: src.id, label: label(src), summary: summary + (causeMoves ? ` · Cause # ${src.cause_no} moved here` : "") + (countyMoves ? ` · County: ${tgt.county} → ${src.county}` : "") });
    for (const l of off) await audit(req, "link_revoked", { case_id: src.id, link_id: l.id, kind: l.kind, name: l.name, why: "case merged into another case" });
  } catch (x) { await db.query("ROLLBACK").catch(() => {}); throw x; }
  finally { db.release(); }
  return out;
}

// ---------- a merged case is read-only (Dec 9 review) ----------
// Every write that touches a case — by /api/cases/<id>/…, by a record of that case (conversation, date, to-do, time, document,
// invoice, discovery), or by case_id in the body — is refused when the case was merged into another. The one exception:
// turning off a leftover client / co-counsel link.
const BY_RECORD = [
  [/^\/api\/cases\/(\d{1,9})(?:\/|$)/, null],
  [/^\/api\/convos\/(\d{1,9})(?:\/|$)/, "SELECT case_id FROM case_convos WHERE id=$1"],
  [/^\/api\/events\/(\d{1,9})(?:\/|$)/, "SELECT case_id FROM events WHERE id=$1"],
  [/^\/api\/tasks\/(\d{1,9})(?:\/|$)/, "SELECT case_id FROM tasks WHERE id=$1"],
  [/^\/api\/time\/(\d{1,9})(?:\/|$)/, "SELECT case_id FROM time_entries WHERE id=$1"],
  [/^\/api\/documents\/(\d{1,9})(?:\/|$)/, "SELECT case_id FROM documents WHERE id=$1"],
  [/^\/api\/invoices\/(\d{1,9})(?:\/|$)/, "SELECT case_id FROM invoices WHERE id=$1"],
  [/^\/api\/discovery\/items\/(\d{1,9})(?:\/|$)/, "SELECT s.case_id FROM discovery_items i JOIN discovery_sets s ON s.id=i.set_id WHERE i.id=$1"],
  [/^\/api\/discovery\/(\d{1,9})(?:\/|$)/, "SELECT case_id FROM discovery_sets WHERE id=$1"],
];
const ALLOWED_ON_MERGED = [/^\/api\/cases\/\d+\/links\/\d+\/revoke$/];
async function mergedWrite(user, method, path, body) {
  // the path as Express routes it: case-insensitive, %-decoded, repeated slashes collapsed (so /API/Cases/%31… can't slip past)
  try { path = decodeURIComponent(String(path || "")); } catch (e) { path = String(path || ""); }
  path = path.toLowerCase().replace(/\/{2,}/g, "/");
  if (["GET", "HEAD", "OPTIONS"].includes(method) || !path.startsWith("/api/") || ALLOWED_ON_MERGED.some(re => re.test(path))) return null;
  const ids = [];
  for (const [re, sqlText] of BY_RECORD) { const m = path.match(re); if (!m) continue;
    if (!sqlText) ids.push(+m[1]); else { const r = (await q(sqlText, [+m[1]])).rows[0]; if (r && r.case_id) ids.push(+r.case_id); }
    break; }
  if (body && typeof body === "object" && /^\d{1,9}$/.test(String(body.case_id ?? ""))) ids.push(+body.case_id);
  if (!ids.length) return null;
  const c = (await q("SELECT id, tcd_merged_target(id) AS into FROM cases WHERE id = ANY($1::int[]) AND firm_id=$2 AND merged_into IS NOT NULL LIMIT 1", [ids, user.firm_id])).rows[0];
  if (!c) return null;
  // someone who can't open the merged case gets the route's own "Not found", never a hint that it exists or was merged
  const sp = [c.id, user.firm_id];
  if (!(await q(`SELECT 1 FROM cases c WHERE c.id=$1 AND c.firm_id=$2 AND ${access.caseCond(user, "c", sp)}`, sp)).rowCount) return null;
  const tp = [c.into || 0, user.firm_id];
  const t = c.into && (await q(`SELECT c.style, c.cause_no FROM cases c WHERE c.id=$1 AND c.firm_id=$2 AND ${access.caseCond(user, "c", tp)}`, tp)).rows[0];
  return { error: `This case was merged into ${t ? label(t) : "another case"} — work in that case.`, code: "MERGED", into: t ? c.into : null };
}

// ---------- routes ----------
function mount(app, { requireAuth, wrap, audit }) {
  const send = (res, e) => { if (e.reply) return res.status(e.status || 400).json(e.reply); throw e; };
  const caseBrief = async (user, ids) => { if (!ids.length) return {}; const p = [user.firm_id, ids];
    const rows = (await q(`SELECT c.id, c.style, c.cause_no, c.county, c.stage, u.name AS attorney FROM cases c LEFT JOIN users u ON u.id=c.user_id WHERE c.firm_id=$1 AND c.id = ANY($2::int[]) AND ${access.caseCond(user, "c", p)}`, p)).rows;
    return Object.fromEntries(rows.map(c => [c.id, { id: c.id, style: c.style || "Untitled case", cause_no: isPre(c.cause_no) ? null : c.cause_no, county: c.county, attorney: c.attorney, open: c.stage !== "Closed", pre: isPre(c.cause_no) }])); };
  // pending decisions for this person (Today card); a firm admin sees the whole firm's
  async function pending(user, where = "", extra = []) {
    const p = [user.firm_id, ...extra];
    const rows = (await q(`SELECT s.*, e.subject, e.from_addr, e.received_at, e.body, e.parsed, d.name AS decider FROM court_link_suggestions s LEFT JOIN inbound_emails e ON e.id=s.email_id LEFT JOIN users d ON d.id=s.user_id
      WHERE s.firm_id=$1 AND s.status='pending' ${where} AND ${sugCond(user, p)} ORDER BY s.created_at DESC LIMIT 50`, p)).rows;
    const cm = await caseBrief(user, [...new Set(rows.flatMap(r => (r.candidates || []).map(x => +x.id)))]);
    return rows.map(r => ({ id: r.id, email_id: r.email_id, cause_no: r.cause_no, county: r.county, court: r.court, style: r.style, next_setting: r.next_setting,
      subject: r.subject, from_addr: r.from_addr, received_at: r.received_at, preview: preview(r.body, r.parsed), decider: r.user_id === user.id ? null : r.decider || "Shared court inbox",
      candidates: (r.candidates || []).map(x => cm[+x.id] && cm[+x.id].open && cm[+x.id].pre ? { ...cm[+x.id], score: x.score } : null).filter(Boolean) }));
  }
  // Today: this person's questions (a firm admin: the whole firm's), and for an admin the attorneys a new case can go to
  app.get("/api/court-links", requireAuth, wrap(async (req, res) => {
    const attorneys = req.user.role === "admin" ? (await q("SELECT id, name FROM users WHERE firm_id=$1 AND active AND role = ANY($2) ORDER BY name", [req.user.firm_id, LAWYER_ROLES])).rows : [];
    // a firm admin also sees questions closed as "taken": an attorney's case before filing vs. another attorney's case that
    // already has the cause # — merge them (from the first case's page) or mark it done
    // one card per pair of cases (an attorney's "Send to firm admin" and a cause # typed on the other case can both make one)
    const taken = req.user.role === "admin" ? (await q(`SELECT * FROM (SELECT DISTINCT ON (s.case_id, s.other_case_id) s.id, s.cause_no, s.decided_at, s.via, d.name AS who, a.id AS a_id, a.style AS a_style, a.county AS a_county, ua.name AS a_att,
        b.id AS b_id, b.style AS b_style, b.county AS b_county, ub.name AS b_att
      FROM court_link_suggestions s JOIN cases a ON a.id=s.case_id JOIN cases b ON b.id=s.other_case_id LEFT JOIN users d ON d.id=s.decided_by LEFT JOIN users ua ON ua.id=a.user_id LEFT JOIN users ub ON ub.id=b.user_id
      WHERE s.firm_id=$1 AND s.status='taken' AND a.merged_into IS NULL AND a.stage IS DISTINCT FROM 'Closed' AND (a.cause_no ~* '^PRE-' OR btrim(a.cause_no)='') ORDER BY s.case_id, s.other_case_id, s.decided_at DESC) t ORDER BY decided_at DESC LIMIT 20`, [req.user.firm_id])).rows : [];
    res.json({ suggestions: await pending(req.user), attorneys, taken });
  }));
  app.post("/api/court-links/:id/settle", requireAuth, wrap(async (req, res) => {
    if (req.user.role !== "admin") return res.status(403).json({ error: "Only a firm admin can do this." });
    const r = await q(`UPDATE court_link_suggestions s SET status='settled', decided_by=$3, decided_at=now() FROM court_link_suggestions t WHERE t.id=$1 AND t.firm_id=$2 AND t.status='taken'
      AND s.firm_id=t.firm_id AND s.status='taken' AND s.case_id IS NOT DISTINCT FROM t.case_id AND s.other_case_id IS NOT DISTINCT FROM t.other_case_id RETURNING s.id`, [+req.params.id || 0, req.user.firm_id, req.user.id]);   // the card's pair, all of its rows
    if (!r.rowCount) return res.status(404).json({ error: "Not found" });
    await audit(req, "court_link_settled", { suggestion: r.rows[0].id }); res.json({ ok: true });
  }));
  // search the cases this person can see, by client / party name, style or cause # (accents ignored: "Pena" finds "Peña")
  app.get("/api/court-links/find", requireAuth, wrap(async (req, res) => {
    const t = fold(String(req.query.q || "").trim().slice(0, 80)); const p = [req.user.firm_id];
    let w = "c.firm_id=$1 AND c.merged_into IS NULL AND c.stage IS DISTINCT FROM 'Closed'";
    if (t) { p.push("%" + t.replace(/[\\%_]/g, m => "\\" + m) + "%"); const k = "$" + p.length;
      w += ` AND (${FOLD("c.style")} LIKE ${k} OR ${FOLD("c.cause_no")} LIKE ${k} OR ${FOLD("c.court")} LIKE ${k} OR EXISTS (SELECT 1 FROM case_contacts cc JOIN contacts ct ON ct.id=cc.contact_id WHERE cc.case_id=c.id AND (${FOLD("ct.name")} LIKE ${k} OR ${FOLD("ct.company")} LIKE ${k})))`; }
    const not = String(req.query.not || "").split(",").filter(x => /^\d{1,9}$/.test(x)).map(Number).slice(0, 50);
    if (not.length) { p.push(not); w += ` AND NOT (c.id = ANY($${p.length}::int[]))`; }
    const rows = (await q(`SELECT c.id, c.style, c.cause_no, c.county, u.name AS attorney,
        (SELECT string_agg(ct.name, ', ') FROM case_contacts cc JOIN contacts ct ON ct.id=cc.contact_id WHERE cc.case_id=c.id AND cc.role='client') AS clients
      FROM cases c LEFT JOIN users u ON u.id=c.user_id WHERE ${w} AND ${access.caseCond(req.user, "c", p)} ORDER BY c.updated_at DESC NULLS LAST LIMIT 12`, p)).rows;
    res.json({ cases: rows.map(c => ({ id: c.id, style: c.style || "Untitled case", cause_no: isPre(c.cause_no) ? null : c.cause_no, pre: isPre(c.cause_no), county: c.county, attorney: c.attorney, clients: c.clients || "" })) });
  }));
  // Link (dry: what it would do, for the confirm; move_county: the person confirmed moving the case to the notice's county)
  app.post("/api/court-links/:id/link", requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    try { res.json(await link(req, { sugId: req.params.id, caseId: b.case_id, strict: true, moveCounty: b.move_county === true, dry: b.dry === true, audit })); } catch (e) { send(res, e); }
  }));
  app.post("/api/court-links/:id/new", requireAuth, wrap(async (req, res) => {
    try { res.json(await makeNew(req, req.params.id, req.body || {}, audit)); } catch (e) { send(res, e); }
  }));
  // "Not a case email": settled, and it sticks for this cause # and this decider (inbound.js: later emails go to Mail, no question).
  // Questions are per decider, so no other person's email ever joined this one: nothing else needs processing again.
  app.post("/api/court-links/:id/dismiss", requireAuth, wrap(async (req, res) => {
    const p = [+req.params.id || 0, req.user.firm_id];
    const r = await q(`UPDATE court_link_suggestions s SET status='dismissed', decided_by=$${p.push(req.user.id)}, decided_at=now() WHERE s.id=$1 AND s.firm_id=$2 AND s.status='pending' AND ${sugCond(req.user, p)} RETURNING id, email_id, cause_no`, p);
    if (!r.rowCount) return res.status(404).json({ error: "Not found" });
    await audit(req, "court_link_dismissed", { suggestion: r.rows[0].id, email: r.rows[0].email_id, cause_no: r.rows[0].cause_no }); res.json({ ok: true, id: r.rows[0].id });
  }));
  // "Ask me again": undo "Not a case email" (the question comes back on Today)
  app.post("/api/court-links/:id/again", requireAuth, wrap(async (req, res) => {
    const p = [+req.params.id || 0, req.user.firm_id];
    const s = (await q(`SELECT s.* FROM court_link_suggestions s WHERE s.id=$1 AND s.firm_id=$2 AND s.status='dismissed' AND ${sugCond(req.user, p)}`, p)).rows[0];
    if (!s) return res.status(404).json({ error: "Not found" });
    const r = await q("UPDATE court_link_suggestions SET status='pending', decided_by=NULL, decided_at=NULL WHERE id=$1 AND status='dismissed' AND NOT EXISTS (SELECT 1 FROM court_link_suggestions x WHERE x.firm_id=$2 AND upper(x.cause_no)=upper($3) AND x.status='pending' AND COALESCE(x.user_id,0)=COALESCE($4::int,0)) RETURNING id", [s.id, s.firm_id, s.cause_no, s.user_id]);
    // a question for this cause # is already waiting again: this one is closed for good so "Not a case email" no longer sticks
    if (!r.rowCount) await q("UPDATE court_link_suggestions SET status='assigned' WHERE id=$1", [s.id]);
    await audit(req, "court_link_reopened", { suggestion: s.id, cause_no: s.cause_no }); res.json({ ok: true });
  }));
  // "Link to a case" on a court email: attach it to a case (or move it there), audited; dry: what it would do (for the confirm)
  app.post("/api/email-alerts/:id/link", requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    try { res.json(await link(req, { emailId: req.params.id, caseId: b.case_id, strict: false, move: !!b.move, dry: b.dry === true, audit })); } catch (e) { send(res, e); }
  }));
  // the cases an email is on (that this person can see), for the email view; also its waiting question, or the "Not a case
  // email" this person gave for its cause # (with "Ask me again")
  app.get("/api/email-alerts/:id/cases", requireAuth, wrap(async (req, res) => {
    const e = await emailSeen(req.user, req.params.id); if (!e) return res.status(404).json({ error: "Not found" });
    const p = [req.user.firm_id, e.id];
    const rows = (await q(`SELECT c.id FROM cases c, inbound_emails e WHERE e.id=$2 AND c.firm_id=$1 AND NOT (c.id = ANY(COALESCE(e.unlinked_case_ids,'{}')))
      AND (c.id = ANY(e.matched_case_ids) OR (upper(c.cause_no) = ANY(e.causes) AND lower(e.parsed->>'county') = lower(c.county))) AND ${access.caseCond(req.user, "c", p)}`, p)).rows;
    const cm = await caseBrief(req.user, rows.map(r => r.id));
    const n = noticeOf(e);
    const sug = (await pending(req.user, "AND (s.email_id=$2 OR upper(s.cause_no)=$3)", [e.id, n.cause_no || "-"]))[0] || null;
    let dismissed = null;
    if (!sug && n.cause_no && !rows.length) { const dp = [req.user.firm_id, n.cause_no];
      dismissed = (await q(`SELECT s.id FROM court_link_suggestions s WHERE s.firm_id=$1 AND upper(s.cause_no)=$2 AND s.status='dismissed' AND ${sugCond(req.user, dp)} ORDER BY s.decided_at DESC NULLS LAST LIMIT 1`, dp)).rows[0] || null; }
    res.json({ cases: Object.values(cm), notice: n, suggestion: sug, dismissed });
  }));
  // case page: "No court cause # yet — Link a court email". Without a search: only the likely ones (questions whose likely case
  // is this one, and unmatched emails whose names match this case). With a search (accents ignored): any waiting question or
  // unmatched court email this person may see, by cause #, case name or subject — including ones answered "Not a case email".
  app.get("/api/cases/:id/court-links", requireAuth, wrap(async (req, res) => {
    const c = await caseSeen(req.user, req.params.id); if (!c) return res.status(404).json({ error: "Not found" });
    const t = fold(String(req.query.q || "").trim().slice(0, 80));
    const has = x => !t || [x.cause_no, x.style, x.subject].some(v => fold(v).includes(t));
    const sug = (await pending(req.user)).filter(s => t ? has(s) : s.candidates.some(x => x.id === c.id));
    const p = [req.user.firm_id];
    const em = (await q(`SELECT e.id, e.subject, e.from_addr, e.received_at, e.body, e.causes, e.parsed,
        EXISTS (SELECT 1 FROM court_link_suggestions s WHERE s.email_id=e.id AND s.status='dismissed') AS said_no FROM inbound_emails e
      WHERE e.firm_id=$1 AND e.kind='research_alert' AND e.dismissed_at IS NULL AND COALESCE(e.routed,'') <> 'duplicate' AND cardinality(e.causes) > 0
        AND COALESCE(cardinality(e.matched_case_ids),0) = 0 AND e.received_at > now() - interval '120 days'
        AND NOT EXISTS (SELECT 1 FROM cases x WHERE x.firm_id=e.firm_id AND upper(x.cause_no) = ANY(e.causes))
        AND NOT EXISTS (SELECT 1 FROM court_link_suggestions s WHERE s.email_id=e.id AND s.status='pending')
        AND ${emailCond(req.user, p)} ORDER BY e.received_at DESC LIMIT 60`, p)).rows;
    const mine = nameTokens(`${c.style || ""} ${(await q("SELECT string_agg(ct.name, ' ') n FROM case_contacts cc JOIN contacts ct ON ct.id=cc.contact_id WHERE cc.case_id=$1", [c.id])).rows[0].n || ""}`);
    const emails = em.map(e => { const n = noticeOf(e); return { kind: "email", id: e.id, email_id: e.id, cause_no: n.cause_no || (e.causes || [])[0], county: n.county, style: n.style, subject: e.subject, received_at: e.received_at, preview: preview(e.body, e.parsed), said_no: e.said_no,
      best: !!(n.style && mine.size && scoreNames(nameTokens(n.style), mine)) && !(n.county && c.county && lc(n.county) !== lc(c.county)) }; })
      .filter(x => t ? has(x) : x.best && !x.said_no);
    const items = [...sug.map(s => ({ kind: "suggestion", id: s.id, email_id: s.email_id, cause_no: s.cause_no, county: s.county, style: s.style, subject: s.subject, received_at: s.received_at, preview: s.preview, best: s.candidates.some(x => x.id === c.id) })), ...emails];
    items.sort((a, b) => (b.best - a.best) || (new Date(b.received_at) - new Date(a.received_at)));
    res.json({ items: items.slice(0, 20), searched: !!t, pre: isPre(c.cause_no), merged_into: c.merged_into });
  }));
  // link from the case side: a waiting question, or a stored court email (dry: for the confirm)
  app.post("/api/cases/:id/link-email", requireAuth, wrap(async (req, res) => {
    const b = req.body || {}, o = { caseId: req.params.id, strict: true, moveCounty: b.move_county === true, dry: b.dry === true, audit };
    try { res.json(b.suggestion_id ? await link(req, { ...o, sugId: b.suggestion_id }) : await link(req, { ...o, emailId: b.email_id })); } catch (e) { send(res, e); }
  }));
  app.get("/api/cases/:id/merge-preview", requireAuth, wrap(async (req, res) => {
    try { res.json(await mergePreview(req.user, req.params.id, req.query.into)); } catch (e) { send(res, e); }
  }));
  app.post("/api/cases/:id/merge", requireAuth, wrap(async (req, res) => {
    try { res.json(await merge(req, req.params.id, (req.body || {}).into, audit)); } catch (e) { send(res, e); }
  }));
}

module.exports = { mount, link, attachForCause, notWaitingElse, applyAfter, normCause, fakeCause, causeLock, causeTaken, insertCase, mergedWrite, candidates, pendingFor, dismissedFor, suggestFor, emailCond, emailSeen, nameTokens, scoreNames, courtHandler };
