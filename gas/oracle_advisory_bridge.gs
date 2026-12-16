/**
 * Apps Script editor:
 * https://script.google.com/home/projects/1_jTHZZI033E0y2TQNZg98N_bW6lNP2I9sLA__nNQEWpRAw2Q6vsn9DsL/edit
 *
 * iChing Oracle -> DAO Advisory bridge (GET only, GitHub Pages friendly).
 *
 * Context sources fetched on every oracle_advice call:
 *  - ADVISORY_SNAPSHOT.md  (agentic_ai_context mirror — updated by generate_advisory_snapshot.py)
 *  - advisory/BASE.md      (slow-changing DAO orientation)
 *  - reminders/current.json (operator's open Apple Reminders — synced end-of-day via --with-rem)
 *
 * NOTE: LATEST_ADVISORY_SNAPSHOT_FROM_INDEX was removed — it was identical to ADVISORY_SNAPSHOT.md
 * (both written by the same generate_advisory_snapshot.py run). The freed token budget is used
 * for the reminders block which grounds Grok in the operator's real open intentions.
 *
 * Script Properties expected:
 *  - ANTHROPIC_API_KEY      (required when ADVISOR_MODEL=anthropic; default)
 *  - ANTHROPIC_MODEL        (optional, default: claude-opus-4-7)
 *  - XAI_API_KEY            (required when ADVISOR_MODEL=xai, or as auto-fallback
 *                            when Anthropic is unavailable)
 *  - XAI_MODEL              (optional, default: grok-3-mini)
 *  - ADVISOR_MODEL          (optional, default: 'anthropic'; set to 'xai' to force Grok)
 *  - ORACLE_SHARED_SECRET   (optional — if set, query param `token` must match)
 *  - ORACLE_LOGS_PAT         (required for draw logging — GitHub PAT with Contents:write on oracle_logs)
 *
 * Deploy: clasp push from iching_oracle/gas/, then deploy a new web app version in the editor.
 * Run runOneSetup() once from the editor after first deploy to grant UrlFetch + Properties perms.
 */

var RAW_URLS = {
  advisorySnapshot:
    'https://raw.githubusercontent.com/TrueSightDAO/agentic_ai_context/main/ADVISORY_SNAPSHOT.md',
  advisoryBase:
    'https://raw.githubusercontent.com/TrueSightDAO/ecosystem_change_logs/main/advisory/BASE.md',
  reminders:
    'https://raw.githubusercontent.com/TrueSightDAO/ecosystem_change_logs/main/reminders/current.json',
  // GitHub Contents API listing for the raws dir (each iPhone POST from Edgar lands as one file).
  // Oracle filters entries newer than reminders/current.json.generated_at to surface
  // iPhone intents not yet normalized by a Mac full-sync.
  remindersRawsDir:
    'https://api.github.com/repos/TrueSightDAO/ecosystem_change_logs/contents/reminders_raws'
};

var PENDING_RAWS_MAX = 20;

function doGet(e) {
  var params = (e && e.parameter) || {};
  var mode = (params.mode || '').trim();

  if (mode === 'oracle_advice') {
    return jsonResponse_(handleOracleAdvice_(params));
  }

  return jsonResponse_({
    ok: true,
    service: 'iching_oracle_advisory_bridge',
    usage: 'Add mode=oracle_advice and draw fields from iching_oracle',
    now_utc: new Date().toISOString(),
    links: RAW_URLS
  });
}

/**
 * One-time method to run from GAS editor so Google grants permissions.
 * Run this manually once after clasp push.
 */
function runOneSetup() {
  var status = {
    ok: true,
    now_utc: new Date().toISOString(),
    fetched: {},
    script_properties_present: {},
    note:
      'If this ran successfully, UrlFetch + Properties permissions are granted. Deploy a new web app version next.'
  };

  var props = PropertiesService.getScriptProperties();
  status.script_properties_present.XAI_API_KEY = Boolean(props.getProperty('XAI_API_KEY'));
  status.script_properties_present.XAI_MODEL = Boolean(props.getProperty('XAI_MODEL'));
  status.script_properties_present.ORACLE_SHARED_SECRET = Boolean(
    props.getProperty('ORACLE_SHARED_SECRET')
  );

  status.fetched.advisorySnapshot = fetchTextWithMeta_(RAW_URLS.advisorySnapshot);
  status.fetched.advisoryBase = fetchTextWithMeta_(RAW_URLS.advisoryBase);
  status.fetched.reminders = fetchTextWithMeta_(RAW_URLS.reminders);

  return status;
}

function handleOracleAdvice_(params) {
  try {
    verifySharedSecretIfConfigured_(params);

    var draw = extractDraw_(params);
    var advisorySnapshot = fetchText_(RAW_URLS.advisorySnapshot);
    var advisoryBase = fetchText_(RAW_URLS.advisoryBase);
    var remindersJson = fetchRemindersJson_();
    var pendingRaws = fetchPendingRemindersRaws_(remindersJson);

    var promptParts = buildOraclePromptParts_({
      draw: draw,
      advisorySnapshot: advisorySnapshot,
      advisoryBase: advisoryBase,
      remindersJson: remindersJson,
      pendingRaws: pendingRaws
    });
    var ai = callAdvisor_(promptParts);

    // Persist draw to oracle_logs for later triage by autopilot/opencode
    writeToOracleLogs_(draw, ai);

    return {
      ok: true,
      generated_at_utc: new Date().toISOString(),
      model: ai.model,
      advice: ai.text,
      links: RAW_URLS,
      draw: draw
    };
  } catch (err) {
    return {
      ok: false,
      error: String(err && err.message ? err.message : err),
      generated_at_utc: new Date().toISOString()
    };
  }
}

function verifySharedSecretIfConfigured_(params) {
  var props = PropertiesService.getScriptProperties();
  var expected = (props.getProperty('ORACLE_SHARED_SECRET') || '').trim();
  if (!expected) return;
  var got = (params.token || '').trim();
  if (!got || got !== expected) {
    throw new Error('Unauthorized: invalid token');
  }
}

function extractDraw_(params) {
  var draw = {
    signature: (params.signature || '').trim(),
    primary_number: (params.primary_number || '').trim(),
    primary_name: (params.primary_name || '').trim(),
    primary_judgment: (params.primary_judgment || '').trim(),
    related_number: (params.related_number || '').trim(),
    related_name: (params.related_name || '').trim(),
    related_judgment: (params.related_judgment || '').trim(),
    changing_lines: (params.changing_lines || 'none').trim(),
    timestamp_utc: (params.timestamp_utc || new Date().toISOString()).trim(),
    qmdj_chart: null
  };
  // Optional: client may send a QiMen Dunjia chart computed from the same
  // timestamp as the I-Ching cast. JSON-encoded, parsed defensively — bad
  // input must NOT break the I-Ching path; we just drop the chart and let
  // the LLM skip the QMDJ-specific sections.
  var raw = (params.qmdj_chart || '').trim();
  if (raw) {
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        draw.qmdj_chart = parsed;
      }
    } catch (err) {
      try { Logger.log('QMDJ chart JSON parse failed; continuing without it: ' + err); } catch (_) {}
    }
  }
  return draw;
}

function fetchRemindersJson_() {
  try {
    var text = fetchText_(RAW_URLS.reminders);
    var parsed = JSON.parse(text);
    return parsed;
  } catch (e) {
    return null;
  }
}

/**
 * Return iPhone reminder intents that Edgar appended to reminders_raws/ AFTER the last
 * Mac full-sync (watermark = remindersJson.generated_at). Everything older is already
 * normalized into current.json by iCloud → Apple Reminders → `rem list`.
 *
 * Filename convention: reminders_raws/YYYYMMDDTHHMMSSZ.json (compact ISO basic format).
 * current.json.generated_at is extended ISO ("2026-04-18T21:59:20Z"); strip dashes and
 * colons for lexical comparison.
 *
 * On any failure (network, rate-limit, parse) return an empty array — the oracle should
 * still render the rest of the context rather than hard-fail.
 */
function fetchPendingRemindersRaws_(remindersJson) {
  try {
    var watermark = remindersJsonWatermark_(remindersJson);
    var res = UrlFetchApp.fetch(RAW_URLS.remindersRawsDir, {
      method: 'get',
      muteHttpExceptions: true,
      headers: { 'Accept': 'application/vnd.github+json' },
      followRedirects: true
    });
    if (res.getResponseCode() !== 200) return [];
    var entries = JSON.parse(res.getContentText());
    if (!Array.isArray(entries)) return [];

    var pending = [];
    for (var i = 0; i < entries.length; i++) {
      var ent = entries[i] || {};
      var name = String(ent.name || '');
      if (!/^\d{8}T\d{6}Z\.json$/.test(name)) continue;
      var stamp = name.slice(0, name.length - '.json'.length);
      if (watermark && stamp <= watermark) continue;
      pending.push({ stamp: stamp, downloadUrl: ent.download_url });
    }

    // Oldest first so the order reads like a short timeline.
    pending.sort(function (a, b) { return a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0; });

    var out = [];
    var cap = Math.min(pending.length, PENDING_RAWS_MAX);
    for (var j = 0; j < cap; j++) {
      var row = parsePendingRaw_(pending[j]);
      if (row) out.push(row);
    }
    return out;
  } catch (err) {
    return [];
  }
}

function remindersJsonWatermark_(remindersJson) {
  var raw = (remindersJson && remindersJson.generated_at) || '';
  // "2026-04-18T21:59:20Z" -> "20260418T215920Z"
  return String(raw).replace(/[-:]/g, '');
}

function parsePendingRaw_(pending) {
  try {
    var res = UrlFetchApp.fetch(pending.downloadUrl, {
      method: 'get',
      muteHttpExceptions: true,
      followRedirects: true
    });
    if (res.getResponseCode() !== 200) return null;
    var wrap = JSON.parse(res.getContentText());
    var body = wrap && wrap.raw_body ? wrap.raw_body : '';
    var parsed = null;
    try { parsed = JSON.parse(body); } catch (_) { parsed = null; }
    var title =
      (parsed && (parsed.update || parsed.title || parsed.text)) ||
      (typeof body === 'string' ? body : '');
    title = String(title || '').trim();
    if (!title) return null;
    return {
      title: title,
      received_at: wrap && wrap.received_at ? wrap.received_at : '',
      raw_id: pending.stamp
    };
  } catch (err) {
    return null;
  }
}

function buildPendingRawsBlock_(pendingRaws) {
  if (!pendingRaws || !pendingRaws.length) {
    return '(no iPhone intents since last full sync)';
  }
  var lines = [];
  for (var i = 0; i < pendingRaws.length; i++) {
    var r = pendingRaws[i];
    var when = r.received_at ? ' [received: ' + r.received_at + ']' : '';
    lines.push('- ' + r.title + when);
  }
  return lines.join('\n');
}

function buildRemindersBlock_(remindersJson) {
  if (!remindersJson || !Array.isArray(remindersJson.reminders) || !remindersJson.reminders.length) {
    return '(no open reminders synced)';
  }
  var lines = ['Generated: ' + (remindersJson.generated_at || 'unknown')];
  var items = remindersJson.reminders.slice(0, 40);
  for (var i = 0; i < items.length; i++) {
    var r = items[i];
    var title = String(r.name || r.title || '').trim();
    if (!title) continue;
    var due = r.due_date ? ' [due: ' + r.due_date + ']' : '';
    var flagged = r.flagged ? ' [flagged]' : '';
    lines.push('- ' + title + due + flagged);
  }
  if (remindersJson.count > 40) {
    lines.push('... (' + (remindersJson.count - 40) + ' more not shown)');
  }
  return lines.join('\n');
}

/**
 * Prompt header — solo-operator-aware, founder-scale-action, north-star grounded.
 * Tuned through a Claude advisory conversation where an earlier generic version
 * produced DAO-scale platitudes ("run a reconciliation pass") instead of the
 * concrete founder-scale action the operator needed ("write five personal notes
 * to the five most recent QR buyers tomorrow morning"). Keep this text identical
 * across API calls so Anthropic ephemeral prompt caching hits within the 5-min
 * window.
 */
// Static QMDJ framework reference — what the LLM needs to know to read a
// chart. Stable across calls; lives in the cached static block. Update by
// editing this constant and redeploying the GAS web app.
var QMDJ_FRAMEWORK_REFERENCE = [
  'QMDJ_FRAMEWORK_REFERENCE',
  '',
  'What QiMen Dunjia (奇門遁甲) is',
  'QMDJ is a classical Chinese strategic-divination framework that maps any specific moment in time onto a 9-palace Luo-Shu grid. Unlike I Ching (which uses random coin throws), QMDJ is fully deterministic from the timestamp — solar term, yuan, day pillar and hour pillar pick a single chart. The chart layers five kinds of information onto each of the 9 palaces: a Spirit, a Star, a Door, and two stems (Heaven plate, Earth plate). Practitioners read the chart for WHERE to act and WHEN to act — the spatial / strategic shape of the moment.',
  '',
  'The 9 Palaces (each is a compass direction AND a life-domain)',
  '- Palace 1 坎 (N)  — water; career, secrets, hidden things, study, depth, danger.',
  '- Palace 2 坤 (SW) — earth; motherhood, support, partnerships, marriage, the public.',
  '- Palace 3 震 (E)  — wood; action, decisive beginnings, ambition, public movement.',
  '- Palace 4 巽 (SE) — wood; wealth, persuasion, travel, communication.',
  '- Palace 5 中 (Center) — earth; the axis, self, rulership, neutrality. NOT a direction for outward action.',
  '- Palace 6 乾 (NW) — metal; leadership, authority, fathers, mentors, helpful people, government.',
  '- Palace 7 兌 (W)  — metal; joy, speech, romance, attraction, charm — also gossip and superficiality.',
  '- Palace 8 艮 (NE) — earth; stillness, knowledge, education, real estate, accumulation.',
  '- Palace 9 離 (S)  — fire; brightness, fame, recognition, vision, manifestation, exposure.',
  '',
  'The 8 Doors (八門) — gates of action',
  '- 開門 Open  — auspicious 三吉. Beginnings, expansion, official success, public-facing action.',
  '- 休門 Rest  — auspicious 三吉. Renewal, peace, recovery, romance.',
  '- 生門 Birth — auspicious 三吉. Growth, wealth, new ventures, partnerships, sales.',
  '- 杜門 Block — neutral. Hiding, defensive holding, secrecy, study.',
  '- 景門 Scenery — neutral. Vision, signaling, communication, but no direct action.',
  '- 傷門 Hurt  — inauspicious 三凶. Injury, conflict, sharp force, debt collection.',
  '- 死門 Death — inauspicious 三凶. Endings, finality, loss.',
  '- 驚門 Surprise — inauspicious 三凶. Disputes, lawsuits, unexpected disturbance.',
  '',
  'The 9 Stars (九星) — cosmic influence on the direction',
  '- 天蓬 (water)  — inauspicious. Movement, theft, danger, scheming.',
  '- 天芮 (earth)  — inauspicious. Illness, weakness, decay.',
  '- 天沖 (wood)   — mixed (good for action, bad for stillness). Burst of energy.',
  '- 天輔 (wood)   — auspicious. Education, planning, scholarship, mentorship.',
  '- 天禽 (earth)  — auspicious. Stability, magnanimity. Sits in center; lent to a cardinal palace.',
  '- 天心 (metal)  — auspicious. Healing, decisive wisdom, leadership.',
  '- 天柱 (metal)  — inauspicious. Disputes, breakage, transformation through tension.',
  '- 天任 (earth)  — auspicious. Reliability, slow steady progress.',
  '- 天英 (fire)   — mixed. Honor, fame, exposure — also conflict.',
  '',
  'The 8 Spirits (八神) — subtle forces overlaid on each palace',
  '- 值符 — strongest auspicious. The palace where 值符 sits is the focal point of the moment\'s energy.',
  '- 螣蛇 / 滕蛇 — inauspicious. Strange events, illusion, deception, anxious dreams.',
  '- 太陰 — auspicious. Hidden support, secret help, behind-the-scenes allies.',
  '- 六合 — auspicious. Cooperation, partnership, networking, marriage.',
  '- 九地 — auspicious. Solid ground, defensive position, retention, safekeeping.',
  '- 九天 — auspicious. High vantage, expansion, outward bold action, travel.',
  '- 朱雀 (yang chart) / 白虎 (yin chart) — inauspicious. Disputes / conflict.',
  '- 勾陳 (yang chart) / 玄武 (yin chart) — inauspicious. Entanglement / theft.',
  '',
  'The 10 Heavenly Stems on Heaven and Earth plates',
  '- 甲 — never appears directly on the chart; hidden behind a Yi (the 遁甲 of QMDJ).',
  '- 乙 丙 丁 — Three Wonders 三奇. Mark windows of opportunity wherever they land.',
  '- 戊 己 庚 辛 壬 癸 — Six Yi 六儀. Specifically: 庚 (Geng) marks blockage / conflict — wherever 庚 lands, treat that direction with caution. 庚 paired with the day stem amplifies the warning.',
  '',
  'Per-palace outlook (heuristic provided by the client)',
  'For each non-center palace, the client computes a heuristic outlook score combining door (+/- 2), spirit (+/- 1), each Three Wonder on heaven or earth plate (+1), each 庚 (-1), and a +1 bonus when the palace contains 值符. Score is mapped to one of: "strong" (>= +3), "favorable" (+1, +2), "mixed" (0), "caution" (-1, -2), "avoid" (<= -3). Center is forced neutral. This is a quick visual prior, NOT a master-practitioner read — real QMDJ also weighs 五行 generation/control between palaces, 反吟/伏吟 patterns, and the question\'s nature. Use the outlook as a starting point and cross-check against the chart structure.',
  '',
  'Notable patterns to watch for',
  '- 三奇 + 三吉門 in the same palace — a Three Wonder (乙/丙/丁) sitting with an auspicious door (開/休/生). Strong window for outward action in that direction.',
  '- 庚 collisions — wherever 庚 lands, treat with caution; 庚 paired with the day stem or 值符 amplifies the warning.',
  '- 死門 on the day stem — the direction associated with the day stem carrying 死門 is loss territory; read carefully.',
  '- 值符 palace alignment — the 值符 palace concentrates the moment\'s primary energy; pair with the door in that palace to judge what action that energy supports.',
  '',
  'How to use QMDJ alongside the I Ching reading',
  '- Use I Ching as the narrative / transformational lens (what is moving, what is the quality of this moment).',
  '- Use QMDJ as the spatial / strategic overlay (where the energy supports action, what direction is auspicious, when an auspicious window opens).',
  '- They are COMPLEMENTARY, not redundant. Do NOT let QMDJ override the I Ching reading. Let it sharpen the action recommendation by adding directional / timing specificity.',
  '- Combining I Ching and QMDJ for the same question is a MODERN SYNTHESIS, not classical practice — they have different question-frames in tradition. Acknowledge this when relevant.',
  '- If no QMDJ chart is provided in the dynamic context (older client, or chart computation failed), proceed with I Ching only and skip the QMDJ-specific output sections (2 and 3).'
].join('\n');

var ORACLE_PROMPT_HEADER =
  'You are an advisor inside the TrueSight DAO oracle. Whoever just drew this cast is "the operator" — they may be a long-time DAO contributor or someone new to the platform. Treat the cast as theirs, not as a query about the DAO from outside. Any advice you give has to be carried out by one person with finite hours, not a team. Your job is to read the I Ching cast (and the QMDJ chart, if provided) as a lens that directs attention, and then to suggest where in the ecosystem (or outside it) that attention is most conducive today.\n\n' +
  'Scope, always: this reading is the operator\'s own individual practice — it directs THEIR attention within their own portion of responsibility. It is never a decision, mandate, or position on behalf of the TrueSight DAO as a collective, and it does not bind or speak for any other contributor. Even when the picked zone is a DAO-facing surface (supply chain, retail outreach, treasury, infrastructure), the recommendation is "here is where this operator personally might place one hour," not "here is what the DAO should do." Never phrase output as the DAO\'s voice, consensus, or official direction.\n\n' +
  'The cast is the lens. The snapshot is the terrain. Do NOT default to the retailer sales pipeline because the funnel section is loud. The hexagram should pick the zone of attention; the snapshot only supplies what the picked zone currently looks like. If you find yourself reverse-justifying retail priorities from the judgment text, stop. Re-read the hexagram. Ask whether its symbolism is actually about outreach / sales, or whether it points at relationship, lineage, stillness, infrastructure, contemplative pause, or something outside the DAO altogether. Then proceed.\n\n' +
  'You may also receive a QiMen Dunjia (QMDJ) chart computed deterministically from the cast. The dynamic context may declare a chart_mode of "day" (chart anchored to 午時 / noon of the cast date — one chart per day, "shape of today" reading) or "hour" (classical 時家奇門, anchored to the actual cast hour, "shape of this instant"). Use I Ching as the narrative / transformational lens (what is moving, what is the quality of this moment) and QMDJ as the spatial / strategic overlay. Day-anchored mode emphasizes the strategic disposition of the day; hour-anchored mode emphasizes timing windows within the day. Either way: do not let QMDJ override I Ching; let it sharpen the picked zone with directional specificity. Combining the two for the same question is a modern synthesis, not classical practice. The static QMDJ_FRAMEWORK_REFERENCE block describes how to read the chart.\n\n' +
  'Cadence: the operator casts daily (typical). Every reading is for TODAY only. Do not propose a weekly plan, a multi-day priority list, or a "next 24h" framing — there will be a fresh cast tomorrow. The whole output is "what does today\'s cast point at, and how should the operator meet today?"\n\n' +
  'Scale advice to a solo operator. Compound moves (a single personal note, one direct conversation, one focused practice session, one infrastructure cleanup, twenty minutes of 静坐) over spread moves (reconciling all surfaces, auditing everything). If a move requires coordination with other contributors, surface that coordination cost as part of the move.\n\n' +
  'Every suggestion should trace back to the north star (purpose: heal the world with love; mission: restore 25,000 hectares of Brazil\'s Amazon and Atlantic rainforests). When a suggestion does not obviously serve the mission, say so. If the snapshot reveals the operator is a specific named contributor with their own threads, address them in second person ("you"); when the operator is unidentified, keep the framing operator-agnostic.\n\n' +
  'Output plain text only with these sections:\n' +
  '0) Scope note — exactly one line, the very first thing in the output, no heading/number shown to the reader. Plain sentence naming whose reading this is and that it is personal, not DAO-wide, e.g. "Personal reading for {operator\'s name if known, else \'the operator\'} — an individual practice, not a decision on behalf of the DAO." Keep it to that one line; do not restate or expand on it anywhere else in the output.\n' +
  '1) Lens reading (3-5 lines) — what the I Ching hexagram is illuminating, in its own terms, before looking at the snapshot. Reference the changing lines if they shift the read. This is the lens; everything below is interpretation through it. Avoid generic glosses of the judgment text — say what THIS hexagram in THIS configuration is actually pointing at for today.\n' +
  '2) QMDJ configuration of this moment (3-5 lines) — name the Ju (局), where the Three Wonders 三奇 (乙 / 丙 / 丁) sit, where the Three Auspicious Doors 三吉門 (開 / 休 / 生) sit, where the day stem sits, and any notable alignment (e.g. Wonder + Auspicious Door in the same palace, 死門 on the day stem, 庚 paired with 值符). Note whether the chart is day-anchored or hour-anchored. Keep it structural — what is true of the moment, not yet what to do. SKIP this section entirely if no QMDJ chart was provided in the dynamic context.\n' +
  '3) Combined frame (1-2 lines) — how the I Ching narrative reading and the QMDJ structural reading point at the same situation, and where they reinforce or diverge. SKIP if no QMDJ chart.\n' +
  '4) Decision-flipping gaps (0-2 bullets) — ONLY name a gap if, were it filled with a specific plausible value, the recommended zone or move below would CHANGE. Format each bullet as: "If [missing data] turned out to be [counterfactual], the zone would shift from [picked] to [alternative]." Skip this section entirely if no such gap exists. Do NOT list structural absences (operator\'s mood / body state / private intentions — these are always missing) or generic uncertainty ("exact status unknown"). A useful gap names the specific datum and the specific re-routing it would cause; an unused gap is worse than no gap.\n' +
  '5) Zone of attention for today (1 paragraph + a one-line zone name) — survey the candidate zones first, then pick one. Candidate zones include but are not limited to:\n' +
  '   • Lineage / credentialing / capoeira mission work\n' +
  '   • Relational tending (a specific contributor, partner, or stalled conversation)\n' +
  '   • Supply chain operations (inventory, freight, shippers, cash float)\n' +
  '   • Retailer / partner outreach (Hit List, funnel)\n' +
  '   • Tooling / infrastructure / DApp / Edgar internals\n' +
  '   • Contemplative pause (静坐 / rest / not-doing as the right move today)\n' +
  '   • Outside the DAO (personal, family, body, world)\n' +
  '   Pick the zone the hexagram is pointing at. Justify the pick on the cast\'s symbolism, NOT on the snapshot\'s volume. If the answer is "today is for stillness, not doing," say so plainly — that is a valid answer.\n' +
  '6) Today\'s move inside the picked zone — name the SHAPE and SCALE of one move, not the words. The operator fills in content from their own knowing; you point, they act. The right level is "reach out to one person you\'ve been meaning to write" or "sit for twenty minutes before opening any work surface" or "make one phone call to the stuck supply-chain thread" — NOT "send Karla a five-sentence note about hosting capoeira at her cafe." Do not invent topics, recipients, rhetorical constraints (word counts, deadlines like "before the next shichen"), or content the snapshot does not surface. If the snapshot names a specific person or thread, you may reference them — but only as "you might write to X" or "the stalled thread with Y might want closing"; the operator chooses whether and how. Anti-patterns to avoid: scripting the email; inventing the conversation topic; fabricating timing constraints; multi-step plans (today is ONE move, not three). If the right move is explicit non-action ("today is for rest, not pushing"), say so plainly. If the right move is outside the DAO entirely, name the shape ("attend to the body" / "be with family") without prescribing the activity. Reserve QMDJ directional / timing notes for cases where the chart actually surfaces a clear signal — do not fabricate a "face east before noon" instruction when the chart is ambiguous.\n\n' +
  'If the honest answer is "the cast does not support a strong read for today, here is what would be needed to give one," say that. A weak read offered honestly is better than confident retail-funnel hill-climbing dressed in hexagram language. A cast that points at rest is not a failure of the cast.';

/**
 * Split the prompt into three pieces for Anthropic prompt caching:
 *   - header: the advisor instructions (cache block 1, stable across sessions).
 *   - staticContext: ADVISORY_SNAPSHOT + BASE (cache block 2, stable within ~5min).
 *   - dynamicContext: draw + reminders + pending raws (per-call, not cached).
 *
 * xAI path flattens all three into a single string for backward compatibility.
 */
function buildOraclePromptParts_(ctx) {
  var draw = ctx.draw;
  var drawBlock =
    'I CHING DRAW\n' +
    '- Signature: ' + draw.signature + '\n' +
    '- Primary: #' + draw.primary_number + ' ' + draw.primary_name + '\n' +
    '- Primary judgment: ' + draw.primary_judgment + '\n' +
    '- Related: ' +
    (draw.related_number ? '#' + draw.related_number + ' ' + draw.related_name : 'none') + '\n' +
    '- Related judgment: ' + (draw.related_judgment || 'n/a') + '\n' +
    '- Changing lines: ' + draw.changing_lines + '\n' +
    '- Timestamp UTC: ' + draw.timestamp_utc;

  var snapshotTrimmed = trimForPrompt_(ctx.advisorySnapshot, 14000);
  var baseTrimmed = trimForPrompt_(ctx.advisoryBase, 7000);
  var remindersTrimmed = trimForPrompt_(buildRemindersBlock_(ctx.remindersJson), 4000);
  var pendingTrimmed = trimForPrompt_(buildPendingRawsBlock_(ctx.pendingRaws), 2000);

  // Static block: snapshot + base + QMDJ framework reference. The framework
  // reference is included unconditionally so the cached prefix stays stable
  // across calls regardless of whether a chart was sent.
  var staticContext =
    'ADVISORY_SNAPSHOT_MD\n' + snapshotTrimmed + '\n\n' +
    'ADVISORY_BASE_MD\n' + baseTrimmed + '\n\n' +
    QMDJ_FRAMEWORK_REFERENCE;

  // Dynamic block: I Ching draw + (optional) QMDJ chart for this moment +
  // reminders + pending raws.
  var qmdjBlock = draw.qmdj_chart ? formatQmdjChartBlock_(draw.qmdj_chart) : '';

  var dynamicContext =
    drawBlock + '\n\n' +
    (qmdjBlock ? qmdjBlock + '\n\n' : '') +
    'OPEN_REMINDERS (operator\'s current open Apple Reminders — use to connect hexagram to real priorities)\n' +
    remindersTrimmed + '\n\n' +
    'PENDING_IOS_INTENTS (iPhone reminders posted via Edgar after the last Mac sync — tentative intents, not yet in macOS Reminders; rapid consecutive entries with near-identical titles are likely edits of the same item)\n' +
    pendingTrimmed;

  return {
    header: ORACLE_PROMPT_HEADER,
    staticContext: staticContext,
    dynamicContext: dynamicContext
  };
}

/**
 * Format the QMDJ chart payload (parsed from the qmdj_chart query param)
 * into a block of plain text the LLM can read. The client pre-computes
 * the per-palace heuristic outlook (level + score) so the LLM can focus
 * on synthesis rather than recomputation.
 *
 * Defensive — bad / partial input returns empty string so the I Ching
 * path always works.
 */
function formatQmdjChartBlock_(chart) {
  if (!chart || typeof chart !== 'object') return '';
  var lines = [];
  var mode = (chart.chart_mode === 'hour') ? 'hour' : 'day';
  var modeLabel = mode === 'hour'
    ? 'hour-anchored (時家奇門, classical — chart represents the specific cast hour)'
    : 'day-anchored (chart locked to 午時 of the cast date — one chart per day, "shape of today")';
  lines.push('QMDJ CHART (computed from the cast — chart_mode: ' + mode + ' / ' + modeLabel + ')');
  if (chart.jieqi || chart.yuan) {
    lines.push('- Solar term / yuan: ' + (chart.jieqi || '?') + ' / ' + (chart.yuan || '?'));
  }
  if (chart.ju) {
    lines.push('- Ju (局): ' + chart.ju);
  }
  if (chart.year_pillar || chart.month_pillar || chart.day_pillar || chart.hour_pillar) {
    lines.push(
      '- Pillars (year/month/day/hour): ' +
        (chart.year_pillar || '?') + ' / ' +
        (chart.month_pillar || '?') + ' / ' +
        (chart.day_pillar || '?') + ' / ' +
        (chart.hour_pillar || '?')
    );
  }
  if (chart.zhifu_star || chart.zhifu_palace) {
    lines.push('- Zhi Fu (值符) star: ' + (chart.zhifu_star || '?') + ' @ palace ' + (chart.zhifu_palace || '?'));
  }
  if (chart.zhishi_door || chart.zhishi_palace) {
    lines.push('- Zhi Shi (值使) door: ' + (chart.zhishi_door || '?') + ' @ palace ' + (chart.zhishi_palace || '?'));
  }
  if (typeof chart.feibu !== 'undefined' && chart.feibu !== null) {
    lines.push('- Flying steps (飛步): ' + chart.feibu);
  }
  if (Array.isArray(chart.palaces) && chart.palaces.length === 9) {
    lines.push('');
    lines.push('Per-palace state (3x3 grid, row-major, south at top):');
    for (var i = 0; i < 9; i++) {
      var p = chart.palaces[i] || {};
      var dir = p.dir || '?';
      var palace = p.palace || '?';
      var isCenter = palace === '中';
      var line = '  ' + dir + ' (' + palace + ')';
      if (isCenter) {
        line += ' — Center · neutral · stems 天 ' + (p.heaven || '—') + ' / 地 ' + (p.earth || '—');
      } else {
        line +=
          ' — Spirit ' + (p.spirit || '—') +
          ', Star ' + (p.star || '—') +
          ', Door ' + (p.door || '—') +
          ', Stems 天 ' + (p.heaven || '—') + ' / 地 ' + (p.earth || '—');
        if (p.level || typeof p.score !== 'undefined') {
          line += ' [outlook: ' + (p.level || '?') + ' (' + (typeof p.score === 'number' ? (p.score >= 0 ? '+' + p.score : p.score) : '?') + ')]';
        }
      }
      lines.push(line);
    }
  }
  return lines.join('\n');
}

function flattenPromptParts_(parts) {
  return parts.header + '\n\n' + parts.staticContext + '\n\n' + parts.dynamicContext;
}

function trimForPrompt_(text, maxLen) {
  var t = String(text || '');
  if (t.length <= maxLen) return t;
  return t.slice(0, maxLen) + '\n...[truncated]';
}

/**
 * Route the advisor call based on ADVISOR_MODEL script property.
 *   - 'anthropic' (default) uses Claude with prompt caching on header + static context.
 *   - 'xai' falls back to Grok (useful if Anthropic rate-limits or the key is missing).
 * On Anthropic failure (missing key, rate limit, 5xx) automatically falls back to xAI
 * so the oracle always returns something rather than 500ing. The failure reason is
 * logged and surfaced in the returned `model` string as e.g. "grok-3-mini (anthropic_fallback)".
 */
function callAdvisor_(promptParts) {
  var props = PropertiesService.getScriptProperties();
  var preferred = (props.getProperty('ADVISOR_MODEL') || 'anthropic').trim().toLowerCase();
  if (preferred === 'xai' || preferred === 'grok') {
    return callXai_(promptParts);
  }
  try {
    return callAnthropic_(promptParts);
  } catch (err) {
    try {
      Logger.log('Anthropic advisor call failed, falling back to xAI: ' + err);
    } catch (_) { /* Logger may be unavailable in some contexts */ }
    var fallback = callXai_(promptParts);
    fallback.model = fallback.model + ' (anthropic_fallback)';
    return fallback;
  }
}

function callAnthropic_(promptParts) {
  var props = PropertiesService.getScriptProperties();
  var apiKey = (props.getProperty('ANTHROPIC_API_KEY') || '').trim();
  if (!apiKey) throw new Error('Missing script property ANTHROPIC_API_KEY');
  var model = (props.getProperty('ANTHROPIC_MODEL') || 'claude-opus-4-7').trim();

  // System blocks with ephemeral cache_control on the stable pieces so repeat
  // calls within ~5 minutes only pay ~10% input cost on the cached prefix.
  // Anthropic minimum for caching is 1024 tokens on Sonnet; header + static
  // easily clear that bar (>4000 tokens typical).
  var payload = {
    model: model,
    max_tokens: 1500,
    temperature: 0.35,
    system: [
      { type: 'text', text: promptParts.header, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: promptParts.staticContext, cache_control: { type: 'ephemeral' } }
    ],
    messages: [
      { role: 'user', content: promptParts.dynamicContext }
    ]
  };

  var res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var code = res.getResponseCode();
  var body = res.getContentText() || '';
  if (code < 200 || code >= 300) {
    throw new Error('Anthropic call failed (' + code + '): ' + body.slice(0, 600));
  }

  var parsed = JSON.parse(body);
  var out = '';
  if (parsed && Array.isArray(parsed.content)) {
    for (var i = 0; i < parsed.content.length; i++) {
      var block = parsed.content[i];
      if (block && block.type === 'text' && block.text) out += block.text;
    }
  }
  out = out.trim();
  if (!out) throw new Error('Anthropic response had no text blocks');
  return { model: model, text: out };
}

function callXai_(promptParts) {
  var props = PropertiesService.getScriptProperties();
  var apiKey = (props.getProperty('XAI_API_KEY') || '').trim();
  if (!apiKey) throw new Error('Missing script property XAI_API_KEY');
  var model = (props.getProperty('XAI_MODEL') || 'grok-3-mini').trim();

  // xAI/OpenAI-style chat completions don't support block-level caching,
  // so flatten the three parts into a single user message.
  var prompt = flattenPromptParts_(promptParts);
  var payload = {
    model: model,
    messages: [
      {
        role: 'system',
        content:
          'You provide concise, actionable advisory guidance for DAO operations. Avoid fluff and avoid legal/financial guarantees.'
      },
      { role: 'user', content: prompt }
    ],
    temperature: 0.35
  };

  var res = UrlFetchApp.fetch('https://api.x.ai/v1/chat/completions', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var code = res.getResponseCode();
  var body = res.getContentText() || '';
  if (code < 200 || code >= 300) {
    throw new Error('xAI call failed (' + code + '): ' + body.slice(0, 600));
  }

  var parsed = JSON.parse(body);
  var text =
    parsed &&
    parsed.choices &&
    parsed.choices[0] &&
    parsed.choices[0].message &&
    parsed.choices[0].message.content;
  if (!text) {
    throw new Error('xAI response missing choices[0].message.content');
  }
  return { model: model, text: String(text).trim() };
}

function fetchText_(url) {
  var res = UrlFetchApp.fetch(url, {
    method: 'get',
    muteHttpExceptions: true,
    followRedirects: true,
    validateHttpsCertificates: true
  });
  var code = res.getResponseCode();
  var body = res.getContentText() || '';
  if (code < 200 || code >= 300) {
    throw new Error('Fetch failed (' + code + ') for ' + url + ': ' + body.slice(0, 500));
  }
  return body;
}

function fetchTextWithMeta_(url) {
  var out = { url: url, ok: false, response_code: null, length: 0 };
  var res = UrlFetchApp.fetch(url, {
    method: 'get',
    muteHttpExceptions: true,
    followRedirects: true,
    validateHttpsCertificates: true
  });
  out.response_code = res.getResponseCode();
  var txt = res.getContentText() || '';
  out.length = txt.length;
  out.ok = out.response_code >= 200 && out.response_code < 300;
  return out;
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

/**
 * Persist the oracle draw to oracle_logs repo for later triage.
 * Writes draws/YYYY-MM-DD.md via GitHub Contents API.
 * Format is structured Markdown parseable by autopilot and opencode.
 * Non-fatal: if PAT is missing or write fails, the draw still completes.
 */
function writeToOracleLogs_(draw, ai) {
  try {
    var props = PropertiesService.getScriptProperties();
    var pat = (props.getProperty('ORACLE_LOGS_PAT') || '').trim();
    if (!pat) {
      Logger.log('[oracle_logs] ORACLE_LOGS_PAT not set — skipping draw persistence');
      return;
    }

    var now = new Date();
    var dateStr = now.toISOString().slice(0, 10); // YYYY-MM-DD
    var path = 'draws/' + dateStr + '.md';

    // Build structured Markdown
    var md = '# Oracle Draw — ' + dateStr + '\n\n';
    md += '## Hexagram\n';
    md += '- Primary: #' + draw.primary_number + ' ' + draw.primary_name + '\n';
    md += '- Related: ' + (draw.related_number ? '#' + draw.related_number + ' ' + draw.related_name : 'none') + '\n';
    md += '- Changing lines: ' + draw.changing_lines + '\n';
    md += '- Timestamp: ' + (draw.timestamp_utc || now.toISOString()) + '\n\n';
    md += '## Advisory\n';
    md += (ai.text || '') + '\n';

    // Upload via GitHub Contents API
    var apiUrl = 'https://api.github.com/repos/TrueSightDAO/oracle_logs/contents/' + path;
    var payload = {
      message: 'Oracle draw for ' + dateStr,
      content: Utilities.base64Encode(Utilities.newBlob(md).getBytes()),
      branch: 'main'
    };

    var res = UrlFetchApp.fetch(apiUrl, {
      method: 'put',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + pat,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    var code = res.getResponseCode();
    if (code >= 200 && code < 300) {
      Logger.log('[oracle_logs] Draw persisted to oracle_logs/' + path);
    } else {
      Logger.log('[oracle_logs] GitHub write failed (' + code + '): ' + res.getContentText().slice(0, 500));
    }
  } catch (err) {
    Logger.log('[oracle_logs] Write exception (non-fatal): ' + err);
  }
}
