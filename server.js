const express = require('express');
const app = express();
app.use(express.json());
app.use(express.static('public'));
const G = process.env.GEMINI_API_KEY, A = process.env.ANTHROPIC_API_KEY;
const MODE = G ? 'gemini' : A ? 'claude' : 'offline';
 
async function tfetch(url, opts) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 45000), t0 = Date.now();
  try { const r = await fetch(url, { ...opts, signal: ac.signal }); console.log('LLM call ok', Date.now() - t0, 'ms'); return r; }
  catch (e) { throw new Error(e.name === 'AbortError' ? 'Model timed out after 45s. Try another GEMINI_MODEL (e.g. gemini-2.5-flash).' : 'Network error: ' + e.message); }
  finally { clearTimeout(t); }
}
async function llm(system, user) {
  if (G) {
    const r = await tfetch(`https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || 'gemini-2.5-flash'}:generateContent?key=${G}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }], generationConfig: { responseMimeType: 'application/json' } })
    });
    const j = await r.json();
    if (!j.candidates || !j.candidates[0] || !j.candidates[0].content) throw new Error('Gemini error: ' + (j.error ? j.error.message : JSON.stringify(j).slice(0, 300)));
    return j.candidates[0].content.parts.map(x => x.text || '').join('');
  }
  const r = await tfetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': A, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 2500, system, messages: [{ role: 'user', content: user }] })
  });
  const j = await r.json();
  if (!j.content) throw new Error('Claude error: ' + (j.error ? j.error.message : JSON.stringify(j).slice(0, 300)));
  return j.content[0].text;
}
const parse = t => JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
const mins = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
 
// ---------- Agents ----------
async function mastermind(ev) {
  if (MODE === 'offline') return ['Draft a timed schedule', 'Split the budget by category', 'Build a checklist of tasks and items'];
  const o = parse(await llm('You are Mastermind, an event-planning lead. Break the job into 3-4 short steps (schedule, budget split, checklist, ...). Reply JSON: {"steps":["..."]}', JSON.stringify(ev)));
  return o.steps;
}
 
async function workhorse(ev, steps, feedback, prev) {
  if (MODE === 'offline') return offlinePlan(ev, feedback);
  const sys = `You are Workhorse. Complete every step and reply ONLY JSON:
{"schedule":[{"start":"HH:MM","end":"HH:MM","activity":""}],
 "budget":[{"category":"","amount":0,"note":""}],
 "checklist":[{"item":"","due":""}]}
Rules: all money is in Indian Rupees (₹) with realistic Indian prices; budget amounts are numbers that sum EXACTLY to the total budget; schedule is in order with no overlaps; checklist is specific to the event type. If feedback is given, fix every issue.`;
  const p = parse(await llm(sys, JSON.stringify({ event: ev, steps, feedback, previous_plan: prev })));
  return { schedule: p.schedule || [], budget: p.budget || [], checklist: p.checklist || [] };
}
 
async function devil(ev, plan) {
  const issues = [];
  const total = (plan.budget || []).reduce((s, b) => s + Number(b.amount || 0), 0);
  if (Math.abs(total - ev.budget) > 1) issues.push(`Budget adds up to ${total}, but the total budget is ${ev.budget}.`);
  const sch = plan.schedule || [];
  for (let i = 0; i < sch.length; i++) {
    if (mins(sch[i].end) <= mins(sch[i].start)) issues.push(`"${sch[i].activity}" ends before it starts.`);
    if (i && mins(sch[i].start) < mins(sch[i - 1].end)) issues.push(`Timing clash: "${sch[i - 1].activity}" overlaps "${sch[i].activity}".`);
  }
  if ((plan.checklist || []).length < 6) issues.push('Checklist is too short; important items are probably missing.');
  const perGuest = ev.budget / ev.guests;
  if (perGuest < 50) issues.push(`Only ${perGuest.toFixed(0)} per guest. Flag this as a tight budget and cut optional items.`);
  if (MODE !== 'offline') {
    try {
      const o = parse(await llm('You are Devil\'s Advocate. All money is in Indian Rupees (₹), so judge costs by realistic Indian prices, never dollars. Find real risks in this event plan: overspending, unrealistic costs for the guest count, missing items, bad timing, no contingency. Reply JSON: {"issues":["..."]}. Max 3 issues. Empty list if the plan is solid.', JSON.stringify({ event: ev, plan })));
      issues.push(...(o.issues || []));
    } catch (e) { /* keep code-based issues */ }
  }
  return issues;
}
 
// ---------- Offline demo mode (no API key): deliberately makes mistakes first ----------
function offlinePlan(ev, fb) {
  const w = { Venue: .3, 'Food & drinks': fb ? .35 : .42, Decor: .1, Entertainment: .15, 'Contingency': .1 };
  const budget = Object.entries(w).map(([category, p]) => ({ category, amount: Math.round(ev.budget * p), note: `${Math.round(p * 100)}% of total` }));
  const blocks = [['Setup & arrival', 60], ['Opening / welcome', 30], ['Main activity', 90], ['Food break', 60], ['Games & entertainment', 60], ['Closing & cleanup', 45]];
  let t = 10 * 60; const f = n => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
  const schedule = blocks.map(([activity, d], i) => { const s = (!fb && i === 3) ? t - 30 : t; const e = s + d; t = e; return { start: f(s), end: f(e), activity }; });
  const checklist = ['Book venue', 'Confirm guest list (' + ev.guests + ')', 'Order food & drinks', 'Arrange decor', 'Plan entertainment / sound', 'Assign volunteers', 'Prepare first-aid kit', 'Send reminders 2 days before'].map(item => ({ item, due: 'Before ' + ev.date }));
  return { schedule, budget, checklist };
}
 
app.post('/api/plan', async (req, res) => {
  try {
    const ev = { type: String(req.body.type || 'Event'), date: String(req.body.date || ''), budget: Number(req.body.budget), guests: Number(req.body.guests), currency: 'Indian Rupees (INR, ₹)' };
    if (!(ev.budget > 0) || !(ev.guests > 0)) return res.status(400).json({ error: 'Budget and guests must be positive numbers.' });
    const trace = [], log = (agent, msg) => trace.push({ agent, msg });
    const steps = await mastermind(ev);
    log('Mastermind', 'Plan: ' + steps.join(' → '));
    let plan = await workhorse(ev, steps, null, null);
    log('Workhorse', 'Draft 1 ready.');
    let caught = 0;
    for (let round = 1; round <= 3; round++) {
      const issues = await devil(ev, plan);
      if (!issues.length) { log("Devil's Advocate", 'No problems found. Approved.'); break; }
      caught += issues.length;
      log("Devil's Advocate", `Found ${issues.length} issue(s): ` + issues.join(' | '));
      if (round === 3) { log("Devil's Advocate", 'Round limit reached; remaining issues are noted for the organiser.'); plan.open_issues = issues; break; }
      plan = await workhorse(ev, steps, issues, plan);
      log('Workhorse', `Fixed and resubmitted (draft ${round + 1}).`);
    }
    res.json({ mode: MODE, event: ev, trace, plan, caught });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Planning failed: ' + e.message }); }
});
 
app.listen(process.env.PORT || 3000, () => console.log('Agent Trio running, mode:', MODE));
 
