// A station phone downloads only its own circuit.
//
// Every device used to download every student, check-in and circuit of every
// exam ever held on every sync — 641 students on 28 Nov 2026, 389 of them
// hidden. On a phone in the exam hall that download never finished, and
// everything waiting behind it waited too. A station now reads its own exam's
// circuits and check-ins and its own circuit's students; anyone else is looked
// up in the cloud by college ID when an examiner asks for them.
//
//   npm run build:emulator
//   npm run emulator          # terminal 2
//   npm run serve:dist        # terminal 3
//   npm run test:scope
//
// Wipes the emulator database on each run.

import { chromium } from 'playwright-core';
import * as F from './sync-fixture.mjs';

const CHROME =
  process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://127.0.0.1:5199';
const FS = 'http://127.0.0.1:8080/v1/projects/osce-emulator/databases/(default)/documents';

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`   ${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n         expected ${JSON.stringify(expected)}\n         actual   ${JSON.stringify(actual)}`}`);
};

const wiped = await fetch(FS.replace('/v1/', '/emulator/v1/'), { method: 'DELETE' });
if (!wiped.ok) throw new Error(`could not clear emulator: ${wiped.status}`);
console.log('   emulator cleared');

// ── The data: this exam in two circuits, another exam, and hidden students ──
const OTHER_EXAM = '00000000-exam-0000-0000-0000000000ff';
const C1 = '00000000-circ-0000-0000-00000000c001';
const C2 = '00000000-circ-0000-0000-00000000c002';
const id = (n) => `bbbbbbbb-0000-0000-0000-${String(n).padStart(12, '0')}`;
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const student = (n, examIds, extra = {}) => ({
  ...F.candidate(id(n), String(n), `Student ${n}`), examIds, ...extra,
});
const candidates = [
  ...range(1001, 1020).map((n) => student(n, [F.EXAM_ID])),               // circuit 1
  ...range(2001, 2020).map((n) => student(n, [F.EXAM_ID])),               // circuit 2
  ...range(3001, 3010).map((n) => student(n, [OTHER_EXAM])),              // another exam
  ...range(4001, 4010).map((n) => student(n, [OTHER_EXAM], { deleted: true, deletedAt: new Date() })), // hidden
];
const circuit = (cid, n) => ({
  id: cid, examId: F.EXAM_ID, circuitNumber: n, name: '', examiners: [], candidateIds: [], updatedAt: new Date(),
});
const checkIn = (n, circuitId, examId = F.EXAM_ID) => ({
  id: `kkkkkkkk-0000-0000-0000-${String(n).padStart(12, '0')}`, examId, circuitId,
  candidateId: id(n), candidateNumber: String(n), candidateName: `Student ${n}`,
  checkedInAt: new Date(), checkedInBy: 'test', stationsCompleted: [], synced: false, updatedAt: new Date(),
});

function putRows(tables) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('OSCEDatabase');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(Object.keys(tables), 'readwrite');
      for (const [name, rows] of Object.entries(tables)) for (const row of rows) tx.objectStore(name).put(row);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error?.message ?? 'tx failed');
    };
  });
}
function allRows(name) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('OSCEDatabase');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const req = open.result.transaction(name, 'readonly').objectStore(name).getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
  });
}
async function cloud(collection) {
  const out = [];
  let token = '';
  do {
    const j = await (await fetch(`${FS}/${collection}?pageSize=300${token ? `&pageToken=${token}` : ''}`, {
      headers: { Authorization: 'Bearer owner' },
    })).json();
    out.push(...(j.documents ?? []));
    token = j.nextPageToken ?? '';
  } while (token);
  return out;
}

const browser = await chromium.launch({ executablePath: CHROME });

// ── The organiser's computer puts it all in the cloud ──────────────────────
const actx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
const A = await actx.newPage();
A.on('dialog', (d) => d.accept());
await A.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await A.waitForTimeout(2500);
await A.evaluate(F.asAdminDevice);
await A.evaluate(putRows, {
  examTemplates: [F.exam, { ...F.exam, id: OTHER_EXAM, name: 'Other Exam', openForExamining: false }],
  candidates,
  circuits: [circuit(C1, 1), circuit(C2, 2)],
  checkIns: [...range(1001, 1020).map((n) => checkIn(n, C1)), ...range(2001, 2020).map((n) => checkIn(n, C2))],
});
async function adminSync() {
  await A.goto(`${BASE}/settings`, { waitUntil: 'domcontentloaded' });
  await A.waitForTimeout(2000);
  await A.getByRole('button', { name: /Sync Now/i }).click();
  await A.waitForTimeout(10000);
}
await adminSync();
check('setup: all 60 students are in the cloud', (await cloud('candidates')).length, 60);

// ── A phone scans circuit 1's card ──────────────────────────────────────────
const pctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const P = await pctx.newPage();
P.on('dialog', (d) => d.accept());
P.on('pageerror', (e) => console.log(`   !! ${e.message.slice(0, 150)}`));
await P.goto(BASE + (await F.cardPathFor(1)), { waitUntil: 'domcontentloaded' });
await P.waitForTimeout(8000);
await P.getByLabel('Examiner Name').fill('Dr Scope');
await P.getByRole('button', { name: /Start at this station/ }).click();
await P.waitForTimeout(8000);

console.log('\n1. What the phone downloaded');
const local = (await P.evaluate(allRows, 'candidates')).filter((c) => !c.deleted);
const numbers = local.map((c) => Number(c.candidateNumber)).sort((a, b) => a - b);
check('only its own circuit\'s 20 students', numbers, range(1001, 1020));
check('no student of another exam, and no hidden student',
  numbers.filter((n) => n >= 3000).length, 0);
check('its exam\'s check-ins (to place a visiting student)',
  (await P.evaluate(allRows, 'checkIns')).filter((c) => !c.deleted && c.examId === F.EXAM_ID).length, 40);

console.log('\n2. A student from circuit 2, typed by college ID in Arabic digits');
// Formative exam, 30 Nov 2026: an ID typed on an Arabic keyboard matched
// nobody, and a roster student was registered again as a walk-in.
await P.getByRole('button', { name: /^Start Session$/ }).click();
await P.waitForTimeout(2500);
const findBox = P.getByPlaceholder('College ID, or search by name');
await findBox.fill('٢٠٠٥');
await P.getByRole('button', { name: /^Find$/ }).click();
await P.waitForTimeout(4000);
let body = await P.locator('body').innerText();
check('the phone fetched them from the cloud and offers them', /Student 2005/.test(body), true);
check('with the wrong-circuit warning naming circuit 2',
  /checked into Circuit 2, but this station is in Circuit 1/.test(body), true);
check('and they are now on the phone, under the cloud\'s record',
  (await P.evaluate(allRows, 'candidates')).filter((c) => c.candidateNumber === '2005').map((c) => c.id), [id(2005)]);

console.log('\n3. College IDs the cloud does not have for this exam');
await P.reload({ waitUntil: 'domcontentloaded' });
await P.waitForTimeout(4000);
await P.getByPlaceholder('College ID, or search by name').fill('99999');
await P.getByRole('button', { name: /^Find$/ }).click();
await P.waitForTimeout(4000);
check('an unknown ID says so, and points to registering',
  /No student with college ID 99999 in this exam/.test(await P.locator('body').innerText()), true);
await P.getByPlaceholder('College ID, or search by name').fill('3003');
await P.getByRole('button', { name: /^Find$/ }).click();
await P.waitForTimeout(4000);
check('a student of another exam is named, not offered',
  /3003 belongs to Student 3003, who is not enrolled in this exam/.test(await P.locator('body').innerText()), true);

console.log('\n4. Registering a college ID that already belongs to a student elsewhere');
await P.getByRole('button', { name: /Register them at this station/ }).click();
await P.waitForTimeout(800);
const form = P.locator('div.max-w-md', { has: P.getByRole('heading', { name: 'Register a student' }) });
await form.getByPlaceholder('2024001').fill('2010');
await form.locator('input').nth(1).fill('Typed By Examiner');
await form.getByRole('button', { name: /^Register$/ }).click();
await P.waitForTimeout(4000);
body = await P.locator('body').innerText();
check('the real student is offered instead', /already belongs to/.test(body) && /Student 2010/.test(body), true);
check('and no second record was made, here or in the cloud',
  [(await P.evaluate(allRows, 'candidates')).filter((c) => c.candidateNumber === '2010').length,
    (await cloud('candidates')).filter((d) => d.fields.candidateNumber.stringValue === '2010').length], [1, 1]);

console.log('\n5. Leftovers from before must not go back up');
// A phone used before this change holds old copies of other exams' records.
await P.evaluate(putRows, {
  candidates: [{ ...student(3001, [OTHER_EXAM]), name: 'STALE COPY', updatedAt: new Date() }],
  checkIns: [{ ...checkIn(3001, C1, OTHER_EXAM), id: 'kkkkkkkk-stale-0000-0000-000000003001' }],
});
await P.reload({ waitUntil: 'domcontentloaded' });
await P.waitForTimeout(10000);
const c3001 = (await cloud('candidates')).find((d) => d.fields.candidateNumber.stringValue === '3001');
check('another exam\'s student is not overwritten from the phone', c3001?.fields.name.stringValue, 'Student 3001');
check('another exam\'s check-in is not uploaded from the phone',
  (await cloud('checkIns')).some((d) => d.name.endsWith('kkkkkkkk-stale-0000-0000-000000003001')), false);

console.log('\n6. A student moved into this circuit after the phone was set up');
await A.evaluate(putRows, { checkIns: [{ ...checkIn(2015, C1), updatedAt: new Date() }] });
await adminSync();
await P.reload({ waitUntil: 'domcontentloaded' });
await P.waitForTimeout(10000);
const moved = (await P.evaluate(allRows, 'checkIns')).find((c) => c.candidateNumber === '2015');
check('the phone has the move', moved?.circuitId, C1);
check('and the student, with no lookup needed',
  (await P.evaluate(allRows, 'candidates')).some((c) => c.candidateNumber === '2015' && !c.deleted), true);

console.log('\n7. The organiser\'s computer still sees everything');
check('admin device holds all 60 students',
  (await A.evaluate(allRows, 'candidates')).length >= 60, true);

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}\n`);
await browser.close();
process.exit(failures === 0 ? 0 : 1);
