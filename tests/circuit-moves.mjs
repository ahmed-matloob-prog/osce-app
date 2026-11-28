// Moving students between circuits — one at a time on the check-in page, and
// in bulk by re-importing the roster.
//
// Moving used to be Remove, then Check In again: two steps, and stopping after
// the first left a student in no circuit. Re-importing a roster never moved
// anyone. The checks say what must hold now.
//
//   npm run build:emulator
//   npm run emulator          # terminal 2
//   npm run serve:dist        # terminal 3
//   npm run test:moves
//
// Wipes the emulator database on each run.

import { chromium } from 'playwright-core';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as F from './sync-fixture.mjs';

const XLSX = createRequire(import.meta.url)('xlsx');
const CHROME =
  process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = 'http://127.0.0.1:5199';
const DOCS = 'http://127.0.0.1:8080/v1/projects/osce-emulator/databases/(default)/documents';

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`   ${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n         expected ${JSON.stringify(expected)}\n         actual   ${JSON.stringify(actual)}`}`);
};

const wiped = await fetch(DOCS.replace('/v1/', '/emulator/v1/'), { method: 'DELETE' });
if (!wiped.ok) throw new Error(`could not clear emulator: ${wiped.status}`);
console.log('   emulator cleared');

const C1 = '00000000-circ-0000-0000-000000000001';
const C2 = '00000000-circ-0000-0000-000000000002';
const cand = (n) => `cccccccc-0000-0000-0000-00000000${n}`;
const STUDENTS = ['5001', '5002', '5003', '5004'];
const circuit = (id, n) => ({
  id, examId: F.EXAM_ID, circuitNumber: n, name: '', examiners: [], candidateIds: [], updatedAt: new Date(),
});
const checkIn = (n, circuitId) => ({
  id: `kkkkkkkk-0000-0000-0000-00000000${n}`, examId: F.EXAM_ID, circuitId,
  candidateId: cand(n), candidateNumber: n, candidateName: `Student ${n}`,
  checkedInAt: new Date(), checkedInBy: 'test', stationsCompleted: [], synced: false, updatedAt: new Date(),
});

/** Runs inside the page: put rows straight into the app's IndexedDB. */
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

const browser = await chromium.launch({ executablePath: CHROME });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log(`   !! ${e.message.slice(0, 160)}`));

// Dialogs: each confirm() takes the next queued answer; every text is kept.
const dialogs = [];
const answers = [];
page.on('dialog', async (d) => {
  dialogs.push(d.message());
  const yes = d.type() === 'alert' ? true : (answers.shift() ?? true);
  await (yes ? d.accept() : d.dismiss());
});

await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
await page.evaluate(F.asAdminDevice);
await page.evaluate(F.seed, {
  exam: F.exam,
  candidates: STUDENTS.map((n) => ({ ...F.candidate(cand(n), n, `Student ${n}`), stage: 'S2' })),
});
await page.evaluate(putRows, {
  // Circuit 10's id sorts first, as a uuid can: the screen must still go 1, 2, 10.
  circuits: [circuit(C1, 1), circuit(C2, 2), circuit('00000000-circ-0000-0000-000000000000', 10)],
  checkIns: [checkIn('5001', C1), checkIn('5002', C1), checkIn('5003', C2), checkIn('5004', C1)],
  // 5004 has already been scored, so a re-import must not move them.
  evaluations: [{
    id: 'eval-5004', examId: F.EXAM_ID, circuitId: C1, candidateId: cand('5004'), stationId: 'st-1',
    examinerName: 'Dr Test', identifiedBy: 'typed-id', scores: [{ itemId: 'it-1', score: 2 }], notes: '',
    startTime: new Date(), endTime: new Date(), totalScore: 2, maxPossibleScore: 4, synced: false,
  }],
});
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);

const live = async () => (await page.evaluate(allRows, 'checkIns')).filter((c) => !c.deleted);
const circuitOf = async (n) => {
  const rows = (await live()).filter((c) => c.candidateNumber === n);
  return rows.map((c) => (c.circuitId === C1 ? 1 : c.circuitId === C2 ? 2 : '?'));
};
const row = (n) => page.locator('div.bg-gray-50.rounded-lg', { hasText: `#${n}` });
async function openCircuit(n) {
  await page.goto(`${BASE}/checkin/${F.EXAM_ID}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: new RegExp(`^Circuit ${n}\\b`) }).click();
  await page.waitForTimeout(500);
}

// ===========================================================================
console.log('\n1. Move one student from the check-in page');
// ===========================================================================
await openCircuit(1);
const tiles = await page.locator('button.w-full.p-3.text-center div.font-medium').allInnerTexts();
check('circuits are listed in number order', tiles.map((x) => x.trim()), ['Circuit 1', 'Circuit 2', 'Circuit 10']);
const before = (await live()).find((c) => c.candidateNumber === '5001');
answers.push(true);
await row('5001').locator('select').selectOption({ label: 'Circuit 2' });
await page.waitForTimeout(1200);
check('it asked first, naming both circuits',
  /from Circuit 1 to Circuit 2/.test(dialogs.at(-1) ?? ''), true);
check('5001 is now in circuit 2 only', await circuitOf('5001'), [2]);
check('the same check-in record was changed, not a new one made',
  (await live()).find((c) => c.candidateNumber === '5001')?.id, before.id);
check('5001 no longer listed under circuit 1', await row('5001').count(), 0);

answers.push(true);
await row('5004').locator('select').selectOption({ label: 'Circuit 2' });
await page.waitForTimeout(1200);
check('moving a student with marks warns about them',
  /already has 1 marks/.test(dialogs.at(-1) ?? ''), true);
check('and moves them once confirmed', await circuitOf('5004'), [2]);

// Put 5004 back for the import sections, by the same control, answering no first.
await openCircuit(2);
answers.push(false);
await row('5004').locator('select').selectOption({ label: 'Circuit 1' });
await page.waitForTimeout(800);
check('answering no leaves the student where they are', await circuitOf('5004'), [2]);
answers.push(true);
await row('5004').locator('select').selectOption({ label: 'Circuit 1' });
await page.waitForTimeout(1200);
check('answering yes moves them', await circuitOf('5004'), [1]);

// ===========================================================================
console.log('\n2. Remove now asks first');
// ===========================================================================
await openCircuit(1);
answers.push(false);
await row('5002').getByRole('button', { name: 'Remove' }).click();
await page.waitForTimeout(800);
check('it asked', /Remove Student 5002/.test(dialogs.at(-1) ?? ''), true);
check('cancelling keeps the student in their circuit', await circuitOf('5002'), [1]);

// ===========================================================================
console.log('\n3. The move reaches the cloud');
// ===========================================================================
await page.goto(`${BASE}/settings`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await page.getByRole('button', { name: /Sync Now/i }).click();
await page.waitForTimeout(6000);
const cloud = await (await fetch(`${DOCS}/checkIns?pageSize=50`, { headers: { Authorization: 'Bearer owner' } })).json();
const cloudCircuit = (n) => (cloud.documents ?? [])
  .filter((d) => d.fields.candidateNumber?.stringValue === n && !d.fields.deleted?.booleanValue)
  .map((d) => d.fields.circuitId.stringValue);
check('in the cloud, 5001 has one check-in, in circuit 2', cloudCircuit('5001'), [C2]);

// ===========================================================================
console.log('\n4. Re-importing a roster moves students, after showing the list');
// ===========================================================================
const dir = mkdtempSync(join(tmpdir(), 'osce-moves-'));
function rosterFile(name, circuits) {
  const rows = STUDENTS.map((n) => ({ 'الرقم': Number(n), 'الاسم': `Student ${n}`, 'المرحلة': 'S2', 'الدائرة': circuits[n] }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Sheet1');
  const path = join(dir, name);
  XLSX.writeFile(wb, path);
  return path;
}
async function importRoster(path) {
  await page.goto(`${BASE}/candidates`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.getByRole('button', { name: 'Import CSV' }).click();
  await page.waitForTimeout(500);
  await page.locator('select').filter({ hasText: 'Select exam' }).selectOption({ label: F.exam.name });
  await page.locator('input[type=file]').setInputFiles(path);
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /^Import \d+/ }).click();
  await page.waitForTimeout(2500);
}

// Now: 5001 → 2, 5002 → 1, 5003 → 2, 5004 → 1 (has marks).
answers.push(true);
let mark = dialogs.length;
await importRoster(rosterFile('a.xlsx', { 5001: 1, 5002: 2, 5003: 2, 5004: 2 }));
const shown = dialogs.slice(mark);
check('the list of moves was shown before anything changed',
  /puts 2 students in a different circuit/.test(shown[0] ?? ''), true);
check('it names each move', /5001\s+Student 5001:\s+Circuit 2 → 1/.test(shown[0] ?? '') && /5002\s+Student 5002:\s+Circuit 1 → 2/.test(shown[0] ?? ''), true);
check('5001 moved back to circuit 1', await circuitOf('5001'), [1]);
check('5002 moved to circuit 2', await circuitOf('5002'), [2]);
check('5003 untouched (already right)', await circuitOf('5003'), [2]);
check('5004 not moved — already has marks', await circuitOf('5004'), [1]);
check('the summary says 2 moved', /2 moved to a different circuit/.test(shown.at(-1) ?? ''), true);
check('and names the one left because of marks', /1 not moved because they already have marks[\s\S]*5004/.test(shown.at(-1) ?? ''), true);
check('nobody holds two check-ins', (await live()).length, 4);

// ===========================================================================
console.log('\n5. Cancelling the list moves nobody');
// ===========================================================================
answers.push(false);
mark = dialogs.length;
await importRoster(rosterFile('b.xlsx', { 5001: 2, 5002: 2, 5003: 2, 5004: 1 }));
check('5001 stays in circuit 1', await circuitOf('5001'), [1]);
check('the summary says nobody was moved', /chose not to move anyone/.test(dialogs.slice(mark).at(-1) ?? ''), true);

rmSync(dir, { recursive: true, force: true });
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}\n`);
await browser.close();
process.exit(failures === 0 ? 0 : 1);
