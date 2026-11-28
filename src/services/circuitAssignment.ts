import { v4 as uuidv4 } from 'uuid';
import { db, normalizeCandidateNumber } from '../db/schema';
import type { Circuit, CheckIn } from '../types';

/**
 * Assign students to circuits from an imported roster.
 *
 * At 450 students across 15 circuits, scanning each badge on exam morning is
 * forty minutes of data entry with a queue forming. The roster already knows
 * the answer, so this does the whole thing at a desk, days earlier: circuits
 * that do not exist are created, and every student named in the file is
 * assigned to theirs.
 *
 * Assignment is stored as a check-in record because that is what the
 * wrong-circuit warning at a station reads. The record means "this student
 * belongs to this circuit", which is the useful sense — actual attendance is
 * proven by the evaluation itself.
 */

export interface CircuitAssignmentInput {
  candidateNumber: string;
  circuit: number;
}

export interface CircuitAssignmentResult {
  assigned: number;
  circuitsCreated: number[];
  /** Already assigned, and left where they are rather than moved. */
  alreadyAssigned: string[];
  /** In the file but not on the roster — nothing to assign. */
  unknown: string[];
}

export type RemoveCircuitResult =
  | { status: 'removed'; unassigned: number }
  | { status: 'has-marks'; evaluations: number };

/**
 * Delete a circuit, unassigning anyone in it.
 *
 * Refuses if marks have been recorded against it. An evaluation stores the
 * circuit it was taken in, so removing one that has been examined would leave
 * those marks pointing at nothing — the same reason the Firestore rules will
 * not let a device delete an exam template.
 *
 * Soft, because circuits sync between devices now: removing the row would
 * leave every other device free to push its copy back, exactly as deleting an
 * exam used to.
 */
export async function removeCircuit(circuitId: string): Promise<RemoveCircuitResult> {
  const evaluations = await db.evaluations.filter((e) => e.circuitId === circuitId).count();
  if (evaluations > 0) {
    return { status: 'has-marks', evaluations };
  }

  const now = new Date();
  const checkIns = await db.checkIns
    .filter((c) => c.circuitId === circuitId && !c.deleted)
    .toArray();
  if (checkIns.length > 0) {
    await db.checkIns.bulkPut(
      checkIns.map((c) => ({ ...c, deleted: true, deletedAt: now, updatedAt: now, synced: false }))
    );
  }
  await db.circuits.update(circuitId, {
    deleted: true,
    deletedAt: now,
    updatedAt: now,
  });

  return { status: 'removed', unassigned: checkIns.length };
}

export interface DistributionResult {
  assigned: number;
  circuitsCreated: number[];
  perCircuit: Record<number, number>;
  /** Already placed, and left alone. */
  skipped: number;
}

/**
 * Split this exam's students evenly across a number of circuits.
 *
 * For when the split is yours to decide rather than something the registry
 * already recorded in the roster.
 *
 * Students are ordered by college ID and dealt out in blocks, so circuit 1
 * takes the first block of IDs rather than every fifteenth student.
 * Consecutive IDs in one circuit make the door easier to run and a printed
 * circuit list easier to read.
 *
 * Anyone already assigned is left where they are — this must not undo a
 * placement somebody made on purpose.
 */
export async function distributeIntoCircuits(
  examId: string,
  circuitCount: number,
  assignedBy: string
): Promise<DistributionResult> {
  const result: DistributionResult = {
    assigned: 0,
    circuitsCreated: [],
    perCircuit: {},
    skipped: 0,
  };

  if (circuitCount < 1) return result;

  const enrolled = (await db.candidates.toArray()).filter(
    (c) => !c.deleted && c.examIds?.includes(examId)
  );

  const existingCheckIns = (await db.checkIns.where('examId').equals(examId).toArray()).filter((c) => !c.deleted);
  const alreadyPlaced = new Set(existingCheckIns.map((c) => c.candidateId));

  const toPlace = enrolled
    .filter((c) => !alreadyPlaced.has(c.id))
    .sort((a, b) =>
      a.candidateNumber.localeCompare(b.candidateNumber, undefined, { numeric: true })
    );
  result.skipped = enrolled.length - toPlace.length;

  if (toPlace.length === 0) return result;

  // Create circuits 1..N that do not exist yet
  const circuits = (await db.circuits.where('examId').equals(examId).toArray()).filter((c) => !c.deleted);
  const circuitByNumber = new Map(circuits.map((c) => [c.circuitNumber, c]));
  const newCircuits: Circuit[] = [];
  for (let n = 1; n <= circuitCount; n++) {
    if (circuitByNumber.has(n)) continue;
    const circuit: Circuit = {
      id: uuidv4(),
      examId,
      circuitNumber: n,
      name: '',
      examiners: [],
      candidateIds: [],
      // Sync decides which copy is newer by this. Circuits made here used
      // to have none, so the comparison was meaningless for the very rows
      // that carry the whole cohort.
      updatedAt: new Date(),
    };
    newCircuits.push(circuit);
    circuitByNumber.set(n, circuit);
    result.circuitsCreated.push(n);
  }
  if (newCircuits.length > 0) await db.circuits.bulkAdd(newCircuits);

  // Deal out in blocks. The remainder is spread one per circuit across the
  // earliest circuits rather than dumped on the last one.
  const base = Math.floor(toPlace.length / circuitCount);
  const remainder = toPlace.length % circuitCount;

  const checkIns: CheckIn[] = [];
  let index = 0;
  for (let n = 1; n <= circuitCount; n++) {
    const size = base + (n <= remainder ? 1 : 0);
    const circuit = circuitByNumber.get(n)!;
    for (let i = 0; i < size && index < toPlace.length; i++, index++) {
      const candidate = toPlace[index];
      checkIns.push({
        id: uuidv4(),
        examId,
        circuitId: circuit.id,
        candidateId: candidate.id,
        candidateNumber: candidate.candidateNumber,
        candidateName: candidate.name,
        checkedInAt: new Date(),
        checkedInBy: assignedBy,
        stationsCompleted: [],
        synced: false,
      });
    }
    result.perCircuit[n] = size;
  }

  if (checkIns.length > 0) await db.checkIns.bulkAdd(checkIns);
  result.assigned = checkIns.length;

  return result;
}

/**
 * Moving a student to another circuit.
 *
 * This used to be two steps — remove from the old circuit, check in to the new
 * one — and each left room for a mistake: removing the wrong student, or
 * stopping after the first step and leaving somebody in no circuit at all. A
 * move now changes the circuit on the student's existing check-in record in
 * one write, so at no moment are they in no circuit, or in two.
 *
 * Sync merges check-ins newest-wins by updatedAt, so the new circuit reaches
 * every device on its next sync. Marks already taken keep the circuit they
 * were taken in; only where the student goes next changes.
 */
export type MoveOutcome =
  | { status: 'moved'; from: number | null; to: number }
  | { status: 'same' }
  | { status: 'not-found' };

/** Marks this device holds for one student in one exam. */
export async function marksForCandidate(examId: string, candidateId: string): Promise<number> {
  return db.evaluations
    .where('candidateId')
    .equals(candidateId)
    .filter((e) => e.examId === examId)
    .count();
}

export async function moveCheckInToCircuit(
  checkInId: string,
  toCircuitId: string
): Promise<MoveOutcome> {
  return db.transaction('rw', db.checkIns, db.circuits, async () => {
    const checkIn = await db.checkIns.get(checkInId);
    const to = await db.circuits.get(toCircuitId);
    if (!checkIn || checkIn.deleted || !to || to.deleted || to.examId !== checkIn.examId) {
      return { status: 'not-found' } as const;
    }
    if (checkIn.circuitId === toCircuitId) return { status: 'same' } as const;
    const from = await db.circuits.get(checkIn.circuitId);
    await db.checkIns.update(checkInId, {
      circuitId: toCircuitId,
      updatedAt: new Date(),
      synced: false,
    });
    return { status: 'moved', from: from?.circuitNumber ?? null, to: to.circuitNumber } as const;
  });
}

export interface PlannedMove {
  checkInId: string;
  candidateNumber: string;
  candidateName: string;
  fromCircuitId: string;
  from: number;
  toCircuitId: string;
  to: number;
  /** Marks already recorded for this student in this exam, on this device. */
  marks: number;
}

/**
 * Compare a roster file's circuit column with where students are now.
 *
 * `moves` are students the file puts in a different circuit. `blocked` are
 * the same, but the student already has marks in this exam: moving somebody
 * part-way through their circuit is a decision for a person at the check-in
 * desk, not a side effect of re-importing a file, so those are reported and
 * left alone. Nothing is changed here — the caller shows the plan first.
 */
export async function planCircuitMoves(
  examId: string,
  rows: CircuitAssignmentInput[]
): Promise<{ moves: PlannedMove[]; blocked: PlannedMove[] }> {
  const moves: PlannedMove[] = [];
  const blocked: PlannedMove[] = [];
  if (rows.length === 0) return { moves, blocked };

  const byNumber = new Map(
    (await db.candidates.toArray())
      .filter((c) => !c.deleted)
      .map((c) => [normalizeCandidateNumber(c.candidateNumber), c])
  );
  const circuits = (await db.circuits.where('examId').equals(examId).toArray()).filter((c) => !c.deleted);
  const circuitById = new Map(circuits.map((c) => [c.id, c]));
  const circuitByNumber = new Map(circuits.map((c) => [c.circuitNumber, c]));
  const checkInByCandidate = new Map(
    (await db.checkIns.where('examId').equals(examId).toArray())
      .filter((c) => !c.deleted)
      .map((c) => [c.candidateId, c])
  );
  const marks = new Map<string, number>();
  for (const e of await db.evaluations.where('examId').equals(examId).toArray()) {
    marks.set(e.candidateId, (marks.get(e.candidateId) ?? 0) + 1);
  }

  const seen = new Set<string>();
  for (const row of rows) {
    const candidate = byNumber.get(normalizeCandidateNumber(row.candidateNumber));
    if (!candidate || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    const checkIn = checkInByCandidate.get(candidate.id);
    const current = checkIn && circuitById.get(checkIn.circuitId);
    const target = circuitByNumber.get(row.circuit);
    if (!checkIn || !current || !target || current.id === target.id) continue;
    const move: PlannedMove = {
      checkInId: checkIn.id,
      candidateNumber: candidate.candidateNumber,
      candidateName: candidate.nameAr || candidate.name,
      fromCircuitId: current.id,
      from: current.circuitNumber,
      toCircuitId: target.id,
      to: target.circuitNumber,
      marks: marks.get(candidate.id) ?? 0,
    };
    (move.marks > 0 ? blocked : moves).push(move);
  }
  const order = (a: PlannedMove, b: PlannedMove) =>
    a.candidateNumber.localeCompare(b.candidateNumber, undefined, { numeric: true });
  return { moves: moves.sort(order), blocked: blocked.sort(order) };
}

/**
 * Apply a plan from planCircuitMoves, in one transaction. A student whose
 * check-in changed between the plan and the confirmation (moved or removed
 * at the desk meanwhile) is skipped rather than overwritten.
 */
export async function applyCircuitMoves(moves: PlannedMove[]): Promise<number> {
  return db.transaction('rw', db.checkIns, async () => {
    const now = new Date();
    let applied = 0;
    for (const m of moves) {
      const checkIn = await db.checkIns.get(m.checkInId);
      if (!checkIn || checkIn.deleted || checkIn.circuitId !== m.fromCircuitId) continue;
      await db.checkIns.update(m.checkInId, { circuitId: m.toCircuitId, updatedAt: now, synced: false });
      applied++;
    }
    return applied;
  });
}

export async function assignCircuitsFromRoster(
  examId: string,
  rows: CircuitAssignmentInput[],
  assignedBy: string
): Promise<CircuitAssignmentResult> {
  const result: CircuitAssignmentResult = {
    assigned: 0,
    circuitsCreated: [],
    alreadyAssigned: [],
    unknown: [],
  };

  if (rows.length === 0) return result;

  // Everything is read once up front. Doing lookups per student turns 450
  // imports into 1,350 round trips to IndexedDB.
  const candidates = await db.candidates.toArray();
  const byNumber = new Map(
    candidates
      .filter((c) => !c.deleted)
      .map((c) => [normalizeCandidateNumber(c.candidateNumber), c])
  );

  const circuits = (await db.circuits.where('examId').equals(examId).toArray()).filter((c) => !c.deleted);
  const circuitByNumber = new Map(circuits.map((c) => [c.circuitNumber, c]));

  const existingCheckIns = (await db.checkIns.where('examId').equals(examId).toArray()).filter((c) => !c.deleted);
  const assignedCandidateIds = new Set(existingCheckIns.map((c) => c.candidateId));

  // Create any circuit the file refers to but the exam does not have yet, so
  // importing a roster is the only setup step needed.
  const newCircuits: Circuit[] = [];
  for (const number of new Set(rows.map((r) => r.circuit))) {
    if (circuitByNumber.has(number)) continue;
    const circuit: Circuit = {
      id: uuidv4(),
      examId,
      circuitNumber: number,
      name: '',
      examiners: [],
      candidateIds: [],
      updatedAt: new Date(),
    };
    newCircuits.push(circuit);
    circuitByNumber.set(number, circuit);
    result.circuitsCreated.push(number);
  }
  if (newCircuits.length > 0) await db.circuits.bulkAdd(newCircuits);
  result.circuitsCreated.sort((a, b) => a - b);

  const checkIns: CheckIn[] = [];
  for (const row of rows) {
    const candidate = byNumber.get(normalizeCandidateNumber(row.candidateNumber));
    if (!candidate) {
      result.unknown.push(row.candidateNumber);
      continue;
    }

    // Never move somebody who is already assigned. A re-import must not
    // silently relocate students an admin placed by hand.
    if (assignedCandidateIds.has(candidate.id)) {
      result.alreadyAssigned.push(row.candidateNumber);
      continue;
    }

    const circuit = circuitByNumber.get(row.circuit)!;
    assignedCandidateIds.add(candidate.id);
    checkIns.push({
      id: uuidv4(),
      examId,
      circuitId: circuit.id,
      candidateId: candidate.id,
      candidateNumber: candidate.candidateNumber,
      candidateName: candidate.name,
      checkedInAt: new Date(),
      checkedInBy: assignedBy,
      stationsCompleted: [],
      synced: false,
    });
  }

  if (checkIns.length > 0) await db.checkIns.bulkAdd(checkIns);
  result.assigned = checkIns.length;

  return result;
}
