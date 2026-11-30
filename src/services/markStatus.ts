import type { Evaluation, ExamTemplate, MarkDecision } from '../types';

/**
 * Which marks count, and why the others do not.
 *
 * Every mark ever scored stays in the cloud — they are write-once there — and
 * stays in the record. A mark does not count when:
 *
 * - the examiner re-scored the student at the station: the new mark names the
 *   one it replaces (`supersedes`), so the earlier one is replaced; or
 * - an organiser decided it does not count (a rehearsal mark, the wrong
 *   student) — see ExamTemplate.markDecisions.
 *
 * Results use only the counted marks. The rest are reported as history.
 */

export type MarkState =
  | { status: 'counted' }
  | { status: 'replaced'; by: Evaluation }
  | { status: 'not-counted'; decision: MarkDecision };

/** Milliseconds from a Date, an ISO string or a Firestore Timestamp. */
export function timeOf(value: unknown): number {
  if (!value) return 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' || typeof value === 'number') return new Date(value).getTime() || 0;
  const v = value as { toDate?: () => Date; seconds?: number };
  if (typeof v.toDate === 'function') return v.toDate().getTime();
  if (typeof v.seconds === 'number') return v.seconds * 1000;
  return 0;
}

/** The latest decision for each mark. */
export function latestDecisions(exam: ExamTemplate | undefined): Map<string, MarkDecision> {
  const latest = new Map<string, MarkDecision>();
  for (const d of exam?.markDecisions ?? []) {
    const current = latest.get(d.evaluationId);
    if (!current || timeOf(d.decidedAt) >= timeOf(current.decidedAt)) latest.set(d.evaluationId, d);
  }
  return latest;
}

export function markStates(
  evaluations: Evaluation[],
  exam: ExamTemplate | undefined
): Map<string, MarkState> {
  const decisions = latestDecisions(exam);
  const setAside = (e: Evaluation) => decisions.get(e.id)?.counted === false;
  // A re-score replaces the earlier mark only while the re-score itself
  // counts: set the re-score aside and the earlier mark stands again.
  const replacedBy = new Map<string, Evaluation>();
  for (const e of evaluations) {
    if (e.supersedes && !setAside(e)) {
      const other = replacedBy.get(e.supersedes);
      if (!other || timeOf(e.endTime ?? e.startTime) > timeOf(other.endTime ?? other.startTime)) {
        replacedBy.set(e.supersedes, e);
      }
    }
  }
  const states = new Map<string, MarkState>();
  for (const e of evaluations) {
    const decision = decisions.get(e.id);
    if (decision && !decision.counted) states.set(e.id, { status: 'not-counted', decision });
    else if (replacedBy.has(e.id)) states.set(e.id, { status: 'replaced', by: replacedBy.get(e.id)! });
    else states.set(e.id, { status: 'counted' });
  }
  return states;
}

/** The marks results are built from. */
export function countedMarks(evaluations: Evaluation[], exam: ExamTemplate | undefined): Evaluation[] {
  const states = markStates(evaluations, exam);
  return evaluations.filter((e) => states.get(e.id)?.status === 'counted');
}

/**
 * Two decision logs as one: every entry from both, each once, oldest first.
 * Entries are never edited, so an entry is identified by its mark and time.
 */
export function mergeMarkDecisions(
  a: MarkDecision[] | undefined,
  b: MarkDecision[] | undefined
): MarkDecision[] {
  const byKey = new Map<string, MarkDecision>();
  for (const d of [...(a ?? []), ...(b ?? [])]) {
    byKey.set(`${d.evaluationId}|${timeOf(d.decidedAt)}`, { ...d, decidedAt: new Date(timeOf(d.decidedAt)) });
  }
  return [...byKey.values()].sort((x, y) => timeOf(x.decidedAt) - timeOf(y.decidedAt));
}
