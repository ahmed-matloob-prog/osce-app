// A station phone on a slow or stalling connection.
//
// On exam-day trial a phone on 3G sat on "Sending…" for good with one mark
// unsent: every sync uploaded the whole roster and every check-in before the
// marks, and no step had a time limit, so one stalled upload held everything.
//
//   npm run build:emulator
//   npm run emulator          # terminal 2
//   npm run serve:dist        # terminal 3
//   npm run test:slow
//
// Wipes the emulator database on each run.
import { chromium } from 'playwright-core';
import * as F from './sync-fixture.mjs';

const CHROME =
  process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://127.0.0.1:5199';
const FS = 'http://127.0.0.1:8080/v1/projects/osce-emulator/databases/(default)/documents';
const ROSTER = 300;
let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(
    `   ${ok ? 'PASS' : 'FAIL'}  ${label}${
      ok
        ? ''
        : `\n         expected ${JSON.stringify(expected)}\n         actual   ${JSON.stringify(actual)}`
    }`
  );
};

await fetch(
  'http://127.0.0.1:8080/emulator/v1/projects/osce-emulator/databases/(default)/documents',
  { method: 'DELETE' }
);
const browser = await chromium.launch({ executablePath: CHROME });

// ── The organiser: a 300-student exam in two circuits, synced ──────────────
const actx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
const A = await actx.newPage();
A.on('dialog', (d) => d.accept());
await A.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await A.waitForTimeout(2500);
await A.evaluate(F.asAdminDevice);
await A.reload({ waitUntil: 'domcontentloaded' });
await A.waitForTimeout(2500);
const roster = Array.from({ length: ROSTER }, (_, i) =>
  F.candidate(`aaaaaaaa-0000-0000-0000-${String(i + 1).padStart(12, '0')}`, String(3000 + i), `Student ${i + 1}`));
await A.evaluate(F.seed, { exam: F.exam, candidates: roster });
await A.goto(`${BASE}/checkin/${F.EXAM_ID}`, { waitUntil: 'domcontentloaded' });
await A.waitForTimeout(2500);
const split = A.getByRole('button', { name: /^Split them$/ });
await A.locator('div').filter({ has: split }).last().locator('input[type=number]').fill('2');
await split.click();
await A.waitForTimeout(4000);
await A.goto(`${BASE}/settings`, { waitUntil: 'domcontentloaded' });
await A.waitForTimeout(2000);
await A.getByRole('button', { name: /Sync Now/i }).click();
await A.waitForTimeout(12000);

// ── The phone: set up from its card, then watch what it uploads ────────────
const pctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const P = await pctx.newPage();
P.on('dialog', (d) => d.accept());
P.on('pageerror', (e) => console.log(`   !! ${e.message.slice(0, 150)}`));
await P.goto(BASE + (await F.cardPathFor(1)), { waitUntil: 'domcontentloaded' });
await P.waitForTimeout(8000);
await P.getByLabel('Examiner Name').fill('Dr Slow');
await P.getByRole('button', { name: /Start at this station/ }).click();
await P.waitForTimeout(8000); // let the startup sync settle

/** Every document path the phone writes, in the order its write requests go out. */
const written = [];
P.on('request', (req) => {
  if (process.env.DEBUG_SLOW && /8080/.test(req.url())) console.log(`   [req] ${req.method()} ${req.url().slice(0, 110)}`);
  if (!/Firestore\/Write\/|documents:commit/.test(req.url()) || req.method() !== 'POST') return;
  let body = req.postData() ?? '';
  try { body = decodeURIComponent(body.replace(/\+/g, ' ')); } catch { /* keep raw */ }
  for (const m of body.matchAll(/documents\/(candidates|checkIns|circuits|evaluations|exams|config)\/([\w-]+)/g)) {
    written.push(`${m[1]}/${m[2]}`);
  }
});

const putMark = (id) => P.evaluate(({ id, examId }) => new Promise((r, j) => {
  const q = indexedDB.open('OSCEDatabase');
  q.onsuccess = () => {
    const tx = q.result.transaction(['evaluations', 'circuits'], 'readwrite');
    const c = tx.objectStore('circuits').getAll();
    c.onsuccess = () => {
      const circuit = c.result.find((x) => x.examId === examId && !x.deleted && x.circuitNumber === 1);
      tx.objectStore('evaluations').put({
        id, examId, circuitId: circuit.id, candidateId: 'aaaaaaaa-0000-0000-0000-000000000001',
        stationId: 'st-1', examinerName: 'Dr Slow', scores: [], totalScore: 4, maxPossibleScore: 4,
        startTime: new Date(), endTime: new Date(), synced: false, identifiedBy: 'manual',
      });
    };
    tx.oncomplete = () => r(true);
    tx.onerror = () => j(tx.error);
  };
}), { id, examId: F.EXAM_ID });

const inCloud = async (id) =>
  (await fetch(`${FS}/evaluations/${id}`, { headers: { Authorization: 'Bearer owner' } })).status === 200;

const showStation = async () => {
  await P.goto(`${BASE}/session/setup`, { waitUntil: 'domcontentloaded' });
  await P.waitForTimeout(2500);
};

console.log(`\n1. One new mark, one student edited on the phone: what goes up, and in what order`);
const MARK1 = 'eeeeeeee-0000-0000-0000-0000000510a1';
await putMark(MARK1);
// One genuine local change to the roster, so there is something to upload.
await P.evaluate(() => new Promise((r) => {
  const q = indexedDB.open('OSCEDatabase');
  q.onsuccess = () => {
    const tx = q.result.transaction('candidates', 'readwrite');
    const s = tx.objectStore('candidates');
    const g = s.get('aaaaaaaa-0000-0000-0000-000000000007');
    g.onsuccess = () => s.put({ ...g.result, name: 'Student Seven (corrected)', updatedAt: new Date() });
    tx.oncomplete = () => r(true);
  };
}));
// Opening the app syncs by itself, so watch from before the page loads.
written.length = 0;
await showStation();
await P.getByRole('button', { name: /^Send now$/ }).click({ timeout: 2000 }).catch(() => {});
await P.waitForTimeout(12000);
const kinds = (k) => [...new Set(written.filter((w) => w.startsWith(k + '/')))];
console.log(`   written: ${kinds('evaluations').length} mark(s), ${kinds('candidates').length} student(s), ` +
  `${kinds('checkIns').length} check-in(s), ${kinds('circuits').length} circuit(s)`);
check('the mark reached the cloud', await inCloud(MARK1), true);
check('only the one edited student was uploaded, not the roster',
  kinds('candidates'), ['candidates/aaaaaaaa-0000-0000-0000-000000000007']);
check('no unchanged check-in was uploaded', kinds('checkIns').length, 0);
check('no unchanged circuit was uploaded', kinds('circuits').length, 0);
const firstMark = written.findIndex((w) => w.startsWith('evaluations/'));
const firstStudent = written.findIndex((w) => w.startsWith('candidates/'));
check('the mark went up before the roster', firstMark >= 0 && firstMark < firstStudent, true);
const cloudName = await (await fetch(`${FS}/candidates/aaaaaaaa-0000-0000-0000-000000000007`, {
  headers: { Authorization: 'Bearer owner' },
})).json();
check('and the edit itself arrived', cloudName.fields?.name?.stringValue, 'Student Seven (corrected)');

console.log('\n2. The connection stalls: the phone must not sit on "Sending…" for ever');
await P.evaluate(() => localStorage.setItem('osce.test.syncTimeoutMs', '4000'));
const MARK2 = 'eeeeeeee-0000-0000-0000-0000000510a2';
await putMark(MARK2);
// Hold every write request open without ever answering it: a stalled link.
const held = [];
const WRITES = /Firestore\/Write\/channel/;
// Marks also go by plain HTTPS; a dead link stalls that too.
const DIRECT = /documents:commit/;
await pctx.route(WRITES, (route) => { held.push(route); });
await pctx.route(DIRECT, (route) => { held.push(route); });
await P.goto(`${BASE}/session/setup`, { waitUntil: 'domcontentloaded' });
// The app syncs on opening; with writes held, that sync stalls.
await P.waitForTimeout(3000);
const sendingNow = await P.getByRole('button', { name: /Sending/ }).count();
if (!sendingNow) await P.getByRole('button', { name: /^Send now$/ }).click({ timeout: 2000 }).catch(() => {});
await P.waitForTimeout(1000);
if (process.env.DEBUG_SLOW) {
  console.log(`   [debug] held=${held.length} inCloud=${await inCloud(MARK2)} :: ` +
    (await P.locator('body').innerText()).slice(0, 400).split('\n').join(' | '));
}
check('it is trying to send', await P.getByRole('button', { name: /Sending/ }).count(), 1);
await P.waitForTimeout(25000);
check('within the time limit it stops trying, instead of hanging',
  await P.getByRole('button', { name: /^Send now$/ }).isEnabled(), true);
check('and still says the mark has not reached the cloud',
  /1 mark\(s\) have not reached the cloud yet/.test(await P.locator('body').innerText()), true);
check('the mark is not in the cloud', await inCloud(MARK2), false);
check('and the card says why the last try failed',
  /Last try: .*too slow to send marks/.test(await P.locator('body').innerText()), true);

console.log('\n3. The connection comes back: the same mark goes up');
await pctx.unroute(WRITES);
await pctx.unroute(DIRECT);
for (const r of held) await r.abort().catch(() => {});
let arrived = false;
for (let i = 0; i < 12 && !arrived; i++) {
  await P.getByRole('button', { name: /^Send now$/ }).click().catch(() => {});
  await P.waitForTimeout(8000);
  arrived = await inCloud(MARK2);
}
check('the mark reaches the cloud', arrived, true);
await P.waitForTimeout(3000);
check('and the phone agrees, so it can be cleared',
  /All marks from this device have reached the cloud/.test(await P.locator('body').innerText()), true);

console.log('\n4. The cloud saves the mark but its reply never reaches the phone');
// Exam-hall rehearsal, 28 Nov: the mark was in the cloud 46 s after scoring,
// yet the phone kept calling it unsent for minutes — the acknowledgement was
// what got lost. Here the phone's own uploads are held, and the mark is put
// in the cloud by another route, as the cloud would hold it.
const MARK4 = 'eeeeeeee-0000-0000-0000-0000000510a4';
await putMark(MARK4);
const held4 = [];
await pctx.route(WRITES, (route) => { held4.push(route); });
await pctx.route(DIRECT, (route) => { held4.push(route); });
await fetch(`${FS}/evaluations/${MARK4}`, {
  method: 'PATCH',
  headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
  body: JSON.stringify({ fields: { examId: { stringValue: F.EXAM_ID }, synced: { booleanValue: true } } }),
});
check('the mark is in the cloud', await inCloud(MARK4), true);
await P.goto(`${BASE}/session/setup`, { waitUntil: 'domcontentloaded' });
await P.waitForTimeout(3000);
if (!(await P.getByRole('button', { name: /Sending/ }).count())) {
  await P.getByRole('button', { name: /^Send now$/ }).click({ timeout: 2000 }).catch(() => {});
}
let agreed = false;
for (let i = 0; i < 15 && !agreed; i++) {
  await P.waitForTimeout(2000);
  agreed = /All marks from this device have reached the cloud/.test(await P.locator('body').innerText());
}
check('the phone finds out by asking, and lets the examiner clear', agreed, true);
check('while its own upload was still held', held4.length > 0, true);
await pctx.unroute(WRITES);
await pctx.unroute(DIRECT);
for (const r of held4) await r.abort().catch(() => {});

console.log('\n5. A student registered at the station, while the roster download keeps failing');
// Same rehearsal: the examiner registered a student at the station. The
// roster download never finished on that phone, the roster upload is skipped
// when it fails, so the student stayed on the phone — and Clear this device
// only looked at marks.
const WALKIN = 'aaaaaaaa-0000-0000-0000-000000009001';
await P.evaluate((c) => new Promise((r) => {
  const q = indexedDB.open('OSCEDatabase');
  q.onsuccess = () => {
    const tx = q.result.transaction('candidates', 'readwrite');
    tx.objectStore('candidates').put(c);
    tx.oncomplete = () => r(true);
  };
}), {
  ...F.candidate(WALKIN, '9001', 'Walk-in Student'),
  provisional: true, registeredAt: new Date(), registeredBy: 'Dr Slow', registeredWhere: 'station',
});
const LISTEN = /Firestore\/Listen\/channel/;
const heldW = [], heldL = [];
await pctx.route(WRITES, (route) => { heldW.push(route); });
await pctx.route(DIRECT, (route) => { heldW.push(route); }); // the plain-HTTPS road too
await pctx.route(LISTEN, (route) => { heldL.push(route); });
await P.goto(`${BASE}/session/setup`, { waitUntil: 'domcontentloaded' });
await P.waitForTimeout(20000);
const body5 = await P.locator('body').innerText();
check('while nothing gets through, the box says the student has not reached the cloud',
  /1 student\(s\) registered on this device have not reached the cloud/.test(body5), true);
check('and Clear this device is not available',
  await P.getByRole('button', { name: /^Clear this device$/ }).isDisabled(), true);

// Uploads recover; the roster download still fails.
await pctx.unroute(WRITES);
await pctx.unroute(DIRECT);
for (const r of heldW) await r.abort().catch(() => {});
const cloudHas = async (id) =>
  (await fetch(`${FS}/candidates/${id}`, { headers: { Authorization: 'Bearer owner' } })).status === 200;
let up = false;
for (let i = 0; i < 10 && !up; i++) {
  await P.getByRole('button', { name: /^Send now$/ }).click({ timeout: 1000 }).catch(() => {});
  await P.waitForTimeout(6000);
  up = await cloudHas(WALKIN);
}
check('the registered student reaches the cloud, though the roster download still fails', up, true);
let green = false;
for (let i = 0; i < 10 && !green; i++) {
  await P.waitForTimeout(2000);
  green = /All marks from this device have reached the cloud/.test(await P.locator('body').innerText());
}
check('and then the phone may be cleared', green, true);
check('the roster download really was failing throughout', heldL.length > 0, true);
await pctx.unroute(LISTEN);
for (const r of heldL) await r.abort().catch(() => {});

console.log('\n6. Registering a student at the station sends them to the cloud at once');
// Not at the next sync, which reaches students last and, on a slow phone,
// after minutes of downloading. The roster download is failing again here,
// so only the immediate upload can get the student there in time.
const heldL6 = [];
await pctx.route(LISTEN, (route) => { heldL6.push(route); });
await P.goto(`${BASE}/session/setup`, { waitUntil: 'domcontentloaded' });
await P.waitForTimeout(2500);
await P.getByRole('button', { name: /^Start Session$/ }).click();
await P.waitForTimeout(2500);
await P.getByRole('button', { name: /Register them at this station/ }).click();
await P.waitForTimeout(800);
const form = P.locator('div.max-w-md', { has: P.getByRole('heading', { name: 'Register a student' }) });
await form.getByPlaceholder('2024001').fill('9002');
await form.locator('input').nth(1).fill('Registered At Station');
await P.getByRole('button', { name: /^Register$/ }).click();
const findInCloud = async (number) => {
  const j = await (await fetch(`${FS}/candidates?pageSize=1000`, { headers: { Authorization: 'Bearer owner' } })).json();
  return (j.documents ?? []).find((d) => d.fields.candidateNumber?.stringValue === number);
};
let doc6;
for (let i = 0; i < 8 && !doc6; i++) { await P.waitForTimeout(1000); doc6 = await findInCloud('9002'); }
check('the student is in the cloud within seconds of registering', Boolean(doc6), true);
check('with the name the examiner typed', doc6?.fields.name?.stringValue, 'Registered At Station');
check('flagged for checking afterwards', doc6?.fields.provisional?.booleanValue, true);
await pctx.unroute(LISTEN);
for (const r of heldL6) await r.abort().catch(() => {});

console.log('\n7. An iPhone whose SDK connection is dead, while ordinary requests work');
// Rehearsal, 29 Nov 2026: a second iPhone kept a mark for good — Send now did
// nothing — while the same phone could still look students up by plain HTTPS.
// Here everything the SDK sends or reads is held; plain requests are not.
const MARK7 = 'eeeeeeee-0000-0000-0000-0000000510a7';
await putMark(MARK7);
const held7 = [];
const SDK = /Firestore\/(Write|Listen)\/channel/;
await pctx.route(SDK, (route) => { held7.push(route); });
await P.goto(`${BASE}/session/setup`, { waitUntil: 'domcontentloaded' });
let sent7 = false;
for (let i = 0; i < 10 && !sent7; i++) {
  await P.waitForTimeout(1500);
  sent7 = await inCloud(MARK7);
}
check('the mark reaches the cloud anyway, within seconds', sent7, true);
// Read the phone's own record: section 6 left a session open, so the station
// shows its student list rather than the Clear card.
const syncedOnPhone = () => P.evaluate((id) => new Promise((r) => {
  const q = indexedDB.open('OSCEDatabase');
  q.onsuccess = () => {
    const g = q.result.transaction('evaluations').objectStore('evaluations').get(id);
    g.onsuccess = () => r(g.result?.synced === true);
  };
}), MARK7);
let cleared7 = false;
for (let i = 0; i < 10 && !cleared7; i++) {
  await P.waitForTimeout(1500);
  cleared7 = await syncedOnPhone();
}
check('and the phone records it as sent, so it can be cleared', cleared7, true);
const doc7 = await (await fetch(`${FS}/evaluations/${MARK7}`, { headers: { Authorization: 'Bearer owner' } })).json();
check('stored as the SDK would store it (numbers, dates, the cloud\'s own clock)',
  [doc7.fields?.totalScore?.integerValue, Boolean(doc7.fields?.startTime?.timestampValue),
    Boolean(doc7.fields?.syncedAt?.timestampValue), doc7.fields?.synced?.booleanValue], ['4', true, true, true]);
await pctx.unroute(SDK);
for (const r of held7) await r.abort().catch(() => {});

console.log('\n8. A mark scored while a sync is still stuck downloading');
// Rehearsal, 29 Nov 2026, after the fix above: an iPhone's mark still took
// 3 minutes. The sync started when the session opened was still waiting on
// its downloads, and a new sync — the one that would send the mark — is not
// started while another runs. The mark now leaves on Submit, on its own.
await P.evaluate(() => localStorage.setItem('osce.test.syncTimeoutMs', '60000'));
const held8 = [];
await pctx.route(SDK, (route) => { held8.push(route); });
await P.goto(`${BASE}/session/setup`, { waitUntil: 'domcontentloaded' });
await P.waitForTimeout(3000);
if (await P.getByRole('button', { name: /^Start Session$/ }).count()) {
  await P.getByRole('button', { name: /^Start Session$/ }).click();
  await P.waitForTimeout(2000);
}
await P.getByRole('button', { name: /Student 12 / }).first().click();
await P.waitForTimeout(1200);
await P.getByRole('button', { name: /Start scoring|Score again/i }).first().click();
await P.waitForTimeout(1200);
for (const b of await P.getByRole('button', { name: /^Done$/ }).all()) await b.click().catch(() => {});
await P.waitForTimeout(500);
await P.getByRole('button', { name: /Submit Evaluation/i }).click();
const submittedAt = Date.now();
const mark8 = async () => P.evaluate(() => new Promise((r) => {
  const q = indexedDB.open('OSCEDatabase');
  q.onsuccess = () => {
    const g = q.result.transaction('evaluations').objectStore('evaluations').getAll();
    g.onsuccess = () => r(g.result.filter((e) => e.candidateId === 'aaaaaaaa-0000-0000-0000-000000000012')
      .sort((a, b) => new Date(b.endTime) - new Date(a.endTime))[0]?.id ?? null);
  };
}));
let id8 = null;
let sent8 = false;
for (let i = 0; i < 16 && !sent8; i++) {
  await P.waitForTimeout(500);
  id8 = id8 ?? await mark8();
  sent8 = Boolean(id8) && await inCloud(id8);
}
const seconds8 = Math.round((Date.now() - submittedAt) / 1000);
console.log(`   (in the cloud ${seconds8} s after Submit)`);
check('the mark is in the cloud within seconds of Submit', sent8, true);
check('while the SDK connection was held, so the sync was stuck', held8.length > 0, true);

console.log('\n9. Send now, pressed while that sync is still stuck');
const MARK9 = 'eeeeeeee-0000-0000-0000-0000000510a9';
// End the scoring session, so the station shows the card with Send now.
await P.evaluate(() => new Promise((r) => {
  const q = indexedDB.open('OSCEDatabase');
  q.onsuccess = () => {
    const tx = q.result.transaction('examSessions', 'readwrite');
    const s = tx.objectStore('examSessions');
    const g = s.getAll();
    g.onsuccess = () => { for (const x of g.result) s.put({ ...x, isActive: false }); };
    tx.oncomplete = () => r(true);
  };
}));
await P.goto(`${BASE}/session/setup`, { waitUntil: 'domcontentloaded' });
// The sync that starts on opening sends any waiting marks first, so this one
// arrives after it, while that sync is still stuck on its downloads.
await P.waitForTimeout(4000);
await putMark(MARK9);
await P.evaluate(() => window.dispatchEvent(new Event('osce:marks-sent'))); // recount
await P.waitForTimeout(1000);
const sendBtn = P.getByRole('button', { name: /^(Send now|Sending…)$/ });
check('the stuck sync is still running', await P.getByRole('button', { name: /^Sending…$/ }).count(), 1);
check('the button can be pressed though a sync is busy', await sendBtn.isEnabled().catch(() => false), true);
await sendBtn.click().catch(() => {});
let sent9 = false;
for (let i = 0; i < 12 && !sent9; i++) {
  await P.waitForTimeout(500);
  sent9 = await inCloud(MARK9);
}
check('the mark goes up straight away', sent9, true);
await pctx.unroute(SDK);
for (const r of held8) await r.abort().catch(() => {});
await P.evaluate(() => localStorage.setItem('osce.test.syncTimeoutMs', '4000'));

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}\n`);
await browser.close();
process.exit(failures ? 1 : 0);
