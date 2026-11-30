import { useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useExamStore } from '../stores/examStore';
import { useCandidateStore } from '../stores/candidateStore';
import { db } from '../db/schema';
import { mergeCloudEvaluations, fetchStudentsFromCloud } from '../db/sync';
import ReportSheet, { type ReportKind } from '../components/ReportSheet';
import { markStates, timeOf, type MarkState } from '../services/markStatus';
// Reports are printed by the browser, not generated with jsPDF — its fonts
// cannot represent Arabic, and every student here has an Arabic name. See
// components/ReportSheet.
import {
  exportCohortToExcel,
  exportCandidateToExcel,
} from '../services/excelExporter';
import type { Evaluation, Circuit, Candidate } from '../types';
import type { MarkHistoryRow } from '../services/excelExporter';

export default function Reports() {
  const { t } = useTranslation();
  const { exams, loadExams, decideMark } = useExamStore();
  const { candidates, loadCandidates } = useCandidateStore();

  const [selectedExamId, setSelectedExamId] = useState<string>('');
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>('');
  const [evaluations, setEvaluations] = useState<Evaluation[]>([]);
  const [circuits, setCircuits] = useState<Circuit[]>([]);
  // Resolved from the database by id rather than from the roster — see below.
  const [examinedCandidates, setExaminedCandidates] = useState<Candidate[]>([]);
  const [orphanedMarks, setOrphanedMarks] = useState(0);
  /** Marks per exam, so the picker can say which exams actually have results. */
  const [marksByExam, setMarksByExam] = useState<Record<string, number>>({});
  const [pulling, setPulling] = useState(false);
  const [pulledOffline, setPulledOffline] = useState(false);
  /** Bumped to re-run the loader after a manual refresh. */
  const [refreshKey, setRefreshKey] = useState(0);
  /** Which report is open for printing, and for which mark. */
  const [printing, setPrinting] = useState<
    { kind: ReportKind; evaluation?: Evaluation } | null
  >(null);
  const [isLoading, setIsLoading] = useState(false);
  const [reportType, setReportType] = useState<'cohort' | 'candidate' | 'station'>('cohort');

  // Load exams and candidates on mount
  useEffect(() => {
    loadExams();
    loadCandidates();
    // Which exams have results at all. Without this the picker is a list of
    // names that give no clue which one to open.
    db.evaluations.toArray().then((all) => {
      const counts: Record<string, number> = {};
      for (const e of all) counts[e.examId] = (counts[e.examId] ?? 0) + 1;
      setMarksByExam(counts);
    });
  }, [loadExams, loadCandidates]);

  // Load evaluations and circuits when exam is selected
  useEffect(() => {
    if (!selectedExamId) {
      setEvaluations([]);
      setCircuits([]);
      setExaminedCandidates([]);
      setOrphanedMarks(0);
      return;
    }

    const loadData = async () => {
      setIsLoading(true);
      try {
        // Other devices' marks first. Without this the screen shows only what
        // was scored here, and says nothing about the rest.
        setPulling(true);
        const pulled = await mergeCloudEvaluations(selectedExamId);
        setPulledOffline(pulled.offline);
        setPulling(false);

        // Load evaluations
        const evals = await db.evaluations
          .where('examId')
          .equals(selectedExamId)
          .toArray();
        setEvaluations(evals);

        // Who was examined — looked up by id, including students who have since
        // been removed from the roster.
        //
        // This used to filter the live roster, which drops anyone soft-deleted.
        // A student taken off the roster after sitting the exam still has marks,
        // and those marks still belong to them: the cohort report simply counted
        // fewer people than sat, and said nothing about it. A results document
        // that silently loses a candidate is the worst kind of wrong.
        const ids = [...new Set(evals.map((e) => e.candidateId))];
        let rows = await db.candidates.bulkGet(ids);
        // Students this device does not have yet — walk-ins registered at a
        // station since it last synced — are fetched from the cloud by id.
        const missing = ids.filter((_, i) => !rows[i]);
        if (missing.length > 0 && (await fetchStudentsFromCloud(missing)) > 0) {
          rows = await db.candidates.bulkGet(ids);
          loadCandidates();
        }
        setExaminedCandidates(rows.filter((c): c is Candidate => Boolean(c)));
        // Marks whose student is not on this device at all. Usually means this
        // tablet has not pulled the roster yet, and the report would be
        // incomplete if published as it stands.
        setOrphanedMarks(rows.filter((c) => !c).length);

        // Load circuits for this exam
        const examCircuits = (await db.circuits
          .where('examId')
          .equals(selectedExamId)
          .toArray()).filter((c) => !c.deleted);
        setCircuits(examCircuits);
      } catch (error) {
        console.error('Failed to load data:', error);
      } finally {
        setIsLoading(false);
      }
    };

    loadData();
  }, [selectedExamId, refreshKey]);

  const selectedExam = exams.find((e) => e.id === selectedExamId);
  const selectedCandidate =
    examinedCandidates.find((c) => c.id === selectedCandidateId) ??
    candidates.find((c) => c.id === selectedCandidateId);

  // Which marks count. Every mark stays in `evaluations` — the record — and
  // results are built from `counted`: a mark re-scored at the station is
  // replaced by the re-score, and an organiser can set a mark aside (a
  // rehearsal mark, the wrong student). See services/markStatus.
  const states = useMemo(() => markStates(evaluations, selectedExam), [evaluations, selectedExam]);
  const counted = useMemo(
    () => evaluations.filter((e) => states.get(e.id)?.status === 'counted'),
    [evaluations, states]
  );
  const notCounted = evaluations.length - counted.length;

  // Everyone with a counted mark in this exam, roster or not.
  const evaluatedCandidates = useMemo(() => {
    const ids = new Set(counted.map((e) => e.candidateId));
    return examinedCandidates.filter((c) => ids.has(c.id));
  }, [counted, examinedCandidates]);

  // Marks with a story: the same student scored more than once at the same
  // station, or a mark that does not count. Nothing stops an examiner scoring
  // a candidate twice — a mis-scan, a re-score after a mistake, the wrong name
  // picked and fixed by doing it again. Every one of these is shown, and kept.
  const markGroups = (() => {
    const byStudentStation = new Map<string, Evaluation[]>();
    for (const e of evaluations) {
      const key = `${e.candidateId}|${e.stationId}`;
      byStudentStation.set(key, [...(byStudentStation.get(key) ?? []), e]);
    }
    return [...byStudentStation.values()]
      .filter((group) => group.length > 1 || group.some((m) => states.get(m.id)?.status !== 'counted'))
      .map((group) => {
        const marks = group.sort((a, b) => timeOf(a.startTime) - timeOf(b.startTime));
        return {
          candidate: examinedCandidates.find((c) => c.id === marks[0].candidateId),
          marks,
          // Two marks both counting: only a person can say which stands.
          needsDecision: marks.filter((m) => states.get(m.id)?.status === 'counted').length > 1,
          rescored: marks.some((m) => states.get(m.id)?.status === 'replaced'),
        };
      });
  })();

  const unnoticedDuplicates = markGroups.filter((g) => g.needsDecision);
  const corrections = markGroups.filter((g) => !g.needsDecision && g.rescored);
  const setAside = markGroups.filter((g) => !g.needsDecision && !g.rescored);

  const when = (value: unknown) =>
    new Date(timeOf(value)).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
  const describe = (state: MarkState | undefined) =>
    !state || state.status === 'counted'
      ? t('reports.status.counted', 'Counted')
      : state.status === 'replaced'
        ? t('reports.status.replaced', {
            defaultValue: 'Replaced by the re-score at {{time}}',
            time: new Date(timeOf(state.by.startTime)).toLocaleTimeString(),
          })
        : t('reports.status.notCounted', {
            defaultValue: 'Not counted: {{reason}} ({{when}})',
            reason: state.decision.reason,
            when: when(state.decision.decidedAt),
          });

  /** Set a mark aside, or count it again. Asks why; the answer is kept. */
  const decide = async (evaluation: Evaluation, countIt: boolean) => {
    const reason = window.prompt(
      countIt
        ? t('reports.reasonAgainPrompt', 'Why should this mark count again?')
        : t('reports.reasonPrompt', 'Why should this mark not count? For example: rehearsal test, wrong student.')
    );
    if (!reason || !reason.trim() || !selectedExam) return;
    await decideMark(selectedExam.id, evaluation.id, countIt, reason);
  };

  /** Every mark that has a story, for the Mark history sheet. */
  const historyRows = (): MarkHistoryRow[] =>
    markGroups.flatMap((g) =>
      g.marks.map((m) => {
        const state = states.get(m.id);
        const station = selectedExam?.stations.find((st) => st.id === m.stationId);
        return {
          collegeId: g.candidate?.candidateNumber ?? '',
          name: g.candidate?.name ?? '',
          station: station?.name ?? m.stationId,
          examiner: m.examinerName,
          scoredAt: new Date(timeOf(m.endTime ?? m.startTime)),
          score: m.totalScore,
          max: m.maxPossibleScore,
          status: g.needsDecision && state?.status === 'counted'
            ? t('reports.status.needsDecision', 'Counted — another mark also counts: decide which stands')
            : describe(state),
          decidedBy: state?.status === 'not-counted' ? state.decision.decidedBy : '',
        };
      })
    );

  // Get evaluations for selected candidate
  const candidateEvaluations = counted.filter(
    (e) => e.candidateId === selectedCandidateId
  );

  // Excel export - Cohort
  const handleCohortExcel = () => {
    if (!selectedExam || evaluations.length === 0) {
      alert(t('reports.noData', 'No evaluation data available'));
      return;
    }

    exportCohortToExcel(selectedExam, evaluatedCandidates, counted, circuits, historyRows());
  };

  // Excel export - Candidate
  const handleCandidateExcel = () => {
    if (!selectedExam || !selectedCandidate || candidateEvaluations.length === 0) {
      alert(t('reports.selectCandidate', 'Please select a candidate with evaluations'));
      return;
    }

    exportCandidateToExcel(selectedCandidate, selectedExam, candidateEvaluations, circuits);
  };

  return (
    <div className="p-4 md:p-6 max-w-4xl mx-auto">
      <h1 className="text-2xl font-bold text-gray-900 mb-6">{t('reports.title')}</h1>

      {/* Exam Selection */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 mb-4">
        <h2 className="font-semibold text-gray-900 mb-3">{t('reports.selectExam', 'Select Exam')}</h2>
        <select
          value={selectedExamId}
          onChange={(e) => {
            setSelectedExamId(e.target.value);
            setSelectedCandidateId('');
          }}
          className="w-full border border-gray-300 rounded-lg px-3 py-2"
        >
          <option value="">{t('reports.chooseExam', '-- Choose an exam --')}</option>
          {exams.map((exam) => (
            <option key={exam.id} value={exam.id}>
              {exam.name}
              {marksByExam[exam.id]
                ? ` — ${t('reports.marksCount', { count: marksByExam[exam.id] })}`
                : ''}
            </option>
          ))}
        </select>

        {selectedExamId && (
          <div className="mt-3 text-sm text-gray-600">
            {isLoading ? (
              <span>{pulling ? t('reports.pulling') : `${t('common.loading')}...`}</span>
            ) : (
              <span>
                {t('reports.evaluationCount', '{{count}} evaluations found', {
                  count: counted.length,
                })}
                {notCounted > 0 &&
                  ` (${t('reports.notCountedCount', {
                    defaultValue: '{{count}} more not counted',
                    count: notCounted,
                  })})`}
                {' • '}
                {t('reports.candidateCount', '{{count}} candidates', {
                  count: evaluatedCandidates.length,
                })}
                {' · '}
                <button
                  onClick={() => setRefreshKey((n) => n + 1)}
                  className="text-blue-600 hover:text-blue-700 underline underline-offset-2"
                >
                  {t('reports.refresh')}
                </button>
              </span>
            )}
            {/* Marks from other tablets could not be fetched, so what is on
                screen is this device's own view and may be short. */}
            {pulledOffline && !isLoading && (
              <p className="mt-2 text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2">
                {t('reports.offlineResults')}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Nothing chosen yet. The page below the picker was simply empty, which
          is indistinguishable from "this exam has no results". */}
      {!selectedExamId && (
        <p className="text-sm text-gray-500 text-center py-8">{t('reports.choosePrompt')}</p>
      )}

      {/* Nothing to report yet.
          The page used to render the exam picker and then simply stop, with no
          explanation — which reads as a broken report screen rather than an
          exam nobody has scored yet. */}
      {selectedExamId && !isLoading && evaluations.length === 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-6 text-center mb-4">
          <div className="text-4xl mb-3">📊</div>
          <h2 className="font-semibold text-gray-900">{t('reports.emptyTitle')}</h2>
          <p className="text-sm text-gray-500 mt-2 max-w-md mx-auto">
            {t('reports.emptyBody')}
          </p>
        </div>
      )}

      {/* Marks with a story: scored twice, re-scored, or set aside. Which
          counts is shown, and every mark stays in the record. */}
      {markGroups.length > 0 &&
        (() => {
          const stationName = (id: string) =>
            selectedExam?.stations.find((st) => st.id === id)?.name ?? id;

          // Tailwind only keeps classes it can see written out, so the colour
          // is passed as a whole class name rather than built from a fragment.
          const list = (groups: typeof markGroups, toneClass: string) => (
            <ul className={`mt-3 space-y-3 text-sm ${toneClass}`}>
              {groups.map(({ candidate, marks }) => (
                <li key={marks[0].id}>
                  <span className="font-medium">
                    {candidate?.candidateNumber ?? t('reports.unknownStudent')}
                  </span>
                  {candidate?.name ? ` — ${candidate.name}` : ''}
                  {' · '}
                  {stationName(marks[0].stationId)}
                  <ul className="mt-1 space-y-1">
                    {marks.map((m) => {
                      const state = states.get(m.id);
                      const counts = state?.status === 'counted';
                      return (
                        <li key={m.id} className="flex flex-wrap items-center gap-x-2">
                          <span className={counts ? 'font-medium' : 'line-through opacity-60'}>
                            {m.totalScore}/{m.maxPossibleScore} ({m.examinerName},{' '}
                            {new Date(timeOf(m.startTime)).toLocaleTimeString()})
                          </span>
                          <span className="text-xs">{describe(state)}</span>
                          {state?.status !== 'replaced' && (
                            <button
                              onClick={() => decide(m, !counts)}
                              className="text-xs underline underline-offset-2"
                            >
                              {counts ? t('reports.dontCount', "Don't count") : t('reports.countAgain', 'Count again')}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </li>
              ))}
            </ul>
          );

          return (
            <>
              {/* Two marks both counting. Someone has to decide. */}
              {unnoticedDuplicates.length > 0 && (
                <div className="bg-red-50 border border-red-200 rounded-xl p-4 mb-4">
                  <p className="text-sm font-medium text-red-900">
                    {t('reports.duplicateTitle', { count: unnoticedDuplicates.length })}
                  </p>
                  <p className="text-sm text-red-900 mt-1">{t('reports.duplicateBody')}</p>
                  {list(unnoticedDuplicates, 'text-red-900')}
                </div>
              )}

              {/* The examiner was shown the earlier mark and scored again, so
                  the later one is what they meant. Still listed — a correction
                  is a thing a results committee should be able to see. */}
              {corrections.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 mb-4">
                  <p className="text-sm font-medium text-amber-900">
                    {t('reports.correctionTitle', { count: corrections.length })}
                  </p>
                  <p className="text-sm text-amber-900 mt-1">{t('reports.correctionBody')}</p>
                  {list(corrections, 'text-amber-900')}
                </div>
              )}

              {/* Set aside by an organiser, with the reason they gave. */}
              {setAside.length > 0 && (
                <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 mb-4">
                  <p className="text-sm font-medium text-gray-900">
                    {t('reports.setAsideTitle', {
                      defaultValue: '{{count}} mark(s) not counted',
                      count: setAside.length,
                    })}
                  </p>
                  <p className="text-sm text-gray-700 mt-1">
                    {t('reports.setAsideBody', 'An organiser decided these do not count. They stay in the record and in the Mark history sheet.')}
                  </p>
                  {list(setAside, 'text-gray-800')}
                </div>
              )}
            </>
          );
        })()}

      {/* Marks whose student is not on this device. The report would be
          incomplete, and that has to be said before anybody publishes it. */}
      {orphanedMarks > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 mb-4">
          <p className="text-sm text-amber-900 font-medium">
            {t('reports.orphanedTitle', { count: orphanedMarks })}
          </p>
          <p className="text-sm text-amber-900 mt-1">{t('reports.orphanedBody')}</p>
        </div>
      )}

      {/* Report Type Selection */}
      {selectedExamId && evaluations.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 mb-4">
          <h2 className="font-semibold text-gray-900 mb-3">{t('reports.reportType', 'Report Type')}</h2>
          <div className="flex gap-2">
            <button
              onClick={() => setReportType('cohort')}
              className={`flex-1 py-2 px-4 rounded-lg font-medium transition-colors ${
                reportType === 'cohort'
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
            >
              {t('reports.cohortReport', 'Cohort Summary')}
            </button>
            <button
              onClick={() => setReportType('candidate')}
              className={`flex-1 py-2 px-4 rounded-lg font-medium transition-colors ${
                reportType === 'candidate'
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
            >
              {t('reports.candidateReport', 'Candidate Report')}
            </button>
            <button
              onClick={() => setReportType('station')}
              className={`flex-1 py-2 px-4 rounded-lg font-medium transition-colors ${
                reportType === 'station'
                  ? 'bg-blue-600 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
              }`}
            >
              {t('reports.stationReports', 'Station Reports')}
            </button>
          </div>
        </div>
      )}

      {/* Cohort Report Section */}
      {reportType === 'cohort' && selectedExamId && evaluations.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 mb-4">
          <h2 className="font-semibold text-gray-900 mb-3">{t('reports.cohortReport', 'Cohort Summary')}</h2>
          <p className="text-sm text-gray-600 mb-4">
            {t('reports.cohortDescription', 'Generate a summary report for all candidates in this exam.')}
          </p>

          {/* Quick stats */}
          <div className="grid grid-cols-3 gap-4 mb-4">
            <div className="bg-gray-50 rounded-lg p-3 text-center">
              <div className="text-2xl font-bold text-gray-900">{evaluatedCandidates.length}</div>
              <div className="text-xs text-gray-500">{t('reports.candidates', 'Candidates')}</div>
            </div>
            <div className="bg-gray-50 rounded-lg p-3 text-center">
              <div className="text-2xl font-bold text-gray-900">{selectedExam?.stations.length || 0}</div>
              <div className="text-xs text-gray-500">{t('reports.stations', 'Stations')}</div>
            </div>
            <div className="bg-gray-50 rounded-lg p-3 text-center">
              <div className="text-2xl font-bold text-gray-900">{counted.length}</div>
              <div className="text-xs text-gray-500">{t('reports.evaluations', 'Evaluations')}</div>
            </div>
          </div>

          <div className="flex gap-2 mb-2">
            <button
              onClick={handleCohortExcel}
              className="flex-1 bg-green-600 hover:bg-green-700 text-white py-2 rounded-lg font-medium transition-colors"
            >
              {t('reports.downloadExcel', 'Download Excel')}
            </button>
            <button
              onClick={() => setPrinting({ kind: 'cohort' })}
              className="flex-1 bg-blue-600 hover:bg-blue-700 text-white py-2 rounded-lg font-medium transition-colors"
            >
              {t('reports.printPdf')}
            </button>
          </div>
        </div>
      )}

      {/* Candidate Report Section */}
      {reportType === 'candidate' && selectedExamId && evaluations.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 mb-4">
          <h2 className="font-semibold text-gray-900 mb-3">{t('reports.candidateReport', 'Candidate Report')}</h2>

          <select
            value={selectedCandidateId}
            onChange={(e) => setSelectedCandidateId(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 mb-4"
          >
            <option value="">{t('reports.chooseCandidate', '-- Choose a candidate --')}</option>
            {/* Everyone with any mark, so a mark set aside can be found and
                counted again. */}
            {examinedCandidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.candidateNumber} - {candidate.name}
                {evaluatedCandidates.includes(candidate) ? '' : ` (${t('reports.noCountedMark', 'no mark counted')})`}
              </option>
            ))}
          </select>

          {/* Every mark this student has, counted or not, with the means to
              set one aside — a rehearsal mark, the wrong student — or bring
              it back. Nothing is deleted; the decision and its reason are kept. */}
          {selectedCandidateId && (
            <div className="mb-4">
              <h3 className="text-sm font-medium text-gray-900 mb-2">
                {t('reports.marksOfStudent', 'Marks for this student')}
              </h3>
              <ul className="space-y-2 text-sm">
                {evaluations
                  .filter((e) => e.candidateId === selectedCandidateId)
                  .sort((a, b) => timeOf(a.startTime) - timeOf(b.startTime))
                  .map((m) => {
                    const state = states.get(m.id);
                    const counts = state?.status === 'counted';
                    return (
                      <li key={m.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-gray-50 rounded-lg p-2">
                        <span className={counts ? 'font-medium text-gray-900' : 'line-through text-gray-500'}>
                          {selectedExam?.stations.find((st) => st.id === m.stationId)?.name ?? m.stationId}:{' '}
                          {m.totalScore}/{m.maxPossibleScore}
                        </span>
                        <span className="text-gray-500">
                          {m.examinerName}, {when(m.startTime)}
                        </span>
                        <span className="text-xs text-gray-600">{describe(state)}</span>
                        {state?.status !== 'replaced' && (
                          <button
                            onClick={() => decide(m, !counts)}
                            className="ml-auto px-2 py-1 text-xs rounded-md border border-gray-300 text-gray-700 hover:bg-white"
                          >
                            {counts ? t('reports.dontCount', "Don't count") : t('reports.countAgain', 'Count again')}
                          </button>
                        )}
                      </li>
                    );
                  })}
              </ul>
            </div>
          )}

          {selectedCandidateId && candidateEvaluations.length > 0 && (
            <>
              <div className="bg-gray-50 rounded-lg p-3 mb-4">
                <div className="text-sm text-gray-600">
                  {t('reports.stationsCompleted', 'Stations completed: {{count}}/{{total}}', {
                    count: candidateEvaluations.length,
                    total: selectedExam?.stations.length || 0,
                  })}
                </div>
              </div>

              <div className="flex gap-2">
                <button
                  onClick={handleCandidateExcel}
                  className="flex-1 bg-green-600 hover:bg-green-700 text-white py-2 rounded-lg font-medium transition-colors"
                >
                  {t('reports.downloadExcel', 'Download Excel')}
                </button>
                <button
                  onClick={() => setPrinting({ kind: 'candidate' })}
                  className="flex-1 bg-blue-600 hover:bg-blue-700 text-white py-2 rounded-lg font-medium transition-colors"
                >
                  {t('reports.printPdf')}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Station Reports Section */}
      {reportType === 'station' && selectedExamId && evaluations.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 mb-4">
          <h2 className="font-semibold text-gray-900 mb-3">{t('reports.stationReports', 'Station Reports')}</h2>
          <p className="text-sm text-gray-600 mb-4">
            {t('reports.stationDescription', 'Download individual station evaluation reports.')}
          </p>

          <div className="space-y-2 max-h-96 overflow-y-auto">
            {counted.map((evaluation) => {
              const station = selectedExam?.stations.find((s) => s.id === evaluation.stationId);
              const candidate = candidates.find((c) => c.id === evaluation.candidateId);
              const percentage = ((evaluation.totalScore / evaluation.maxPossibleScore) * 100).toFixed(0);

              return (
                <div
                  key={evaluation.id}
                  className="flex items-center justify-between p-3 bg-gray-50 rounded-lg"
                >
                  <div>
                    <div className="font-medium text-gray-900">
                      {candidate?.candidateNumber || 'Unknown'} - {station?.name || 'Unknown Station'}
                    </div>
                    <div className="text-sm text-gray-500">
                      {evaluation.totalScore}/{evaluation.maxPossibleScore} ({percentage}%)
                      {' • '}
                      {evaluation.examinerName}
                    </div>
                  </div>
                  <button
                    onClick={() => setPrinting({ kind: 'station', evaluation })}
                    className="px-3 py-1 text-sm bg-blue-100 text-blue-700 rounded-lg hover:bg-blue-200 transition-colors"
                  >
                    {t('circuitList.print')}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Empty State */}
      {(!selectedExamId || evaluations.length === 0) && (
        <div className="text-center py-12 bg-white rounded-xl border border-gray-200">
          <div className="text-4xl mb-4">📊</div>
          <p className="text-gray-500">
            {!selectedExamId
              ? t('reports.selectExamPrompt', 'Select an exam to view reports')
              : t('reports.noEvaluations', 'No evaluations found for this exam')}
          </p>
          <p className="text-gray-400 text-sm mt-2">
            {t('reports.hint', 'Complete some evaluations to generate reports')}
          </p>
        </div>
      )}
      {printing && selectedExam && (
        <ReportSheet
          kind={printing.kind}
          exam={selectedExam}
          candidates={evaluatedCandidates}
          evaluations={counted}
          circuits={circuits}
          candidate={
            printing.evaluation
              ? examinedCandidates.find((c) => c.id === printing.evaluation?.candidateId)
              : selectedCandidate
          }
          evaluation={printing.evaluation}
          onClose={() => setPrinting(null)}
        />
      )}
    </div>
  );
}
