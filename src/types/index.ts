// OSCE Exam App - Type Definitions

// Scoring option for checklist items
export interface ScoringOption {
  value: number;
  label: string;
  labelAr?: string;
}

// Checklist item with variable scoring
export interface ChecklistItem {
  id: string;
  text: string;
  textAr?: string;
  category?: string;
  scoringOptions: ScoringOption[]; // Fully customizable scoring options
  maxScore: number;
  position: 'before_findings' | 'after_findings'; // Before or after examination findings
}

// Station type
export type StationType = 'history' | 'examination' | 'procedure' | 'communication';

// Station definition
export interface Station {
  id: string;
  stationNumber: number;
  stationType: StationType; // Type of station
  name: string;
  nameAr?: string;
  scenario: string;
  scenarioAr?: string;
  tasks: string[];
  tasksAr?: string[];
  timeLimit: number; // in seconds
  checklistItems: ChecklistItem[];
  examinationFindings?: string; // Only used for 'history' type stations
  examinationFindingsAr?: string;
  globalRatingEnabled: boolean;
}

// Backup code for PIN recovery
export interface BackupCode {
  code: string;     // Hashed code (e.g., "ABCD-1234")
  used: boolean;    // Has it been used?
  usedAt?: Date;    // When was it used?
}

// Exam template
export interface ExamTemplate {
  id: string;
  name: string;
  nameAr?: string;
  description: string;
  descriptionAr?: string;
  stations: Station[];
  createdAt: Date;
  updatedAt: Date;

  // Security fields (PIN system)
  pinEnabled: boolean;        // Is PIN protection enabled?
  adminPin?: string;          // Hashed PIN (4-6 digits) - only if pinEnabled
  reportsPin?: string;        // Optional hashed PIN for reports access
  backupCodes?: BackupCode[]; // 5 one-time recovery codes - only if pinEnabled
  isLocked: boolean;          // Exam state (draft/locked) - only matters if pinEnabled
  lockedAt?: Date;            // When exam was locked
  lockedBy?: string;          // Device ID that locked

  /**
   * Soft delete.
   *
   * Sync pushes every local record up on each run, so removing a row outright
   * achieved nothing: the next sync from any device that still held a copy
   * re-created it in the cloud, and it then spread back to everyone. Marking
   * the record deleted lets the deletion itself travel — it syncs up and down
   * like any other change.
   *
   * It also keeps the protection the Firestore rules were given deliberately:
   * an exam template is hidden and recoverable rather than destroyed, so it
   * cannot be wiped out from under the marks that reference it.
   */
  deleted?: boolean;
  deletedAt?: Date;

  /**
   * Whether stations may be set up for this exam right now.
   *
   * Closed by default — including every exam created before this existed — so
   * that the station chooser and the printed cards only ever offer the exam
   * being run today, not every exam the institution has ever written. A device
   * already pinned to an exam is not thrown off when it closes.
   */
  openForExamining?: boolean;

  /**
   * Random value the check code on each printed station card is derived from,
   * so a card cannot be edited into one for another circuit or station.
   *
   * It syncs like the rest of the exam, so anyone able to read the raw
   * database can read it too. It stops a hand-edited link, not a technical
   * person — the same honest limit as everything else on the device.
   */
  cardSecret?: string;

  /**
   * Decisions about which marks count, oldest first. Append-only: a mark set
   * aside and later counted again has two entries, so the record of who did
   * what, when and why survives. The latest entry for a mark is its state.
   *
   * Kept on the exam because the marks themselves are write-once in the
   * cloud. Merged entry by entry on sync (see mergeMarkDecisions), so two
   * organisers deciding at once do not overwrite each other.
   */
  markDecisions?: MarkDecision[];
}

/** One organiser's decision that a mark does, or does not, count. */
export interface MarkDecision {
  evaluationId: string;
  counted: boolean;
  /** Why, in the organiser's words: "rehearsal test", "wrong student". */
  reason: string;
  decidedAt: Date;
  /** The device it was made on; there are no user accounts. */
  decidedBy: string;
}

// Candidate
//
// `candidateNumber` is the college ID. It is the student's real identity —
// unique, externally assigned, printed on the badge, and encoded in the QR.
export interface Candidate {
  id: string;
  name: string;
  nameAr?: string;
  candidateNumber: string;
  email?: string;
  group?: string;
  stage?: string;
  semester?: string;

  /**
   * Exams this student is enrolled in.
   *
   * A candidate is not owned by one exam. Students resit, and sit different
   * exams in later terms, and they have to stay one person with one college ID
   * so their identity and their marks history hold together. Enrolment is what
   * scopes a roster to an exam; the student record itself is institution-wide.
   *
   * Optional only so records written before enrolment existed still load.
   */
  examIds?: string[];

  // Late registration
  // -----------------
  // Set when a student was added on exam day because they were not on the
  // imported roster. They score exactly like anyone else; the flag exists so
  // an admin can check the typed college ID against the college's records
  // before results are published, since a station is a poor place to type a
  // long number accurately.
  provisional?: boolean;
  registeredAt?: Date;
  registeredBy?: string;
  registeredWhere?: 'station' | 'check-in';

  /**
   * Last local change, used by sync to decide which device's copy wins.
   *
   * Enrolment is merged rather than overwritten — see mergeCloudCandidates —
   * because two devices enrolling the same student in two different exams are
   * both right, and last-write-wins would throw one of them away.
   */
  updatedAt?: Date;

  /** Soft delete — see the note on ExamTemplate. */
  deleted?: boolean;
  deletedAt?: Date;

  /**
   * Set when this record was retired as a duplicate of another record for the
   * same student: the id of the record that replaced it. Marks already sent
   * under this id stay that way in the cloud, so this is how they are found.
   */
  mergedInto?: string;
}

// Circuit examiner assignment
export interface CircuitExaminer {
  stationId: string;
  examinerName: string;
  examinerNameAr?: string;
}

/**
 * The one app-level admin PIN.
 *
 * Unlike everything else a device knows about itself, this **syncs** — that is
 * the whole point. It is set once on the first device, and every other tablet
 * learns it on its first sync, so nobody has to type it into fifteen of them.
 *
 * ── What this protects, and what it does not ────────────────────────────────
 *
 * The hash travels to the cloud and any signed-in device can read it. A PIN is
 * four to six digits, so anyone who can read it can recover the PIN by trying
 * every possibility — that takes no time at all, and no amount of hashing
 * changes it while the secret is that short.
 *
 * So this stops an examiner wandering into the roster. It is not what keeps a
 * determined person away from anybody's marks. That needs accounts and rules
 * enforced on the server — see MULTI-ADMIN-DESIGN.md.
 */
export interface AdminCredential {
  /** Always 'admin'. There is exactly one of these. */
  id: string;
  pinHash: string;
  /** One-time codes, for when the PIN is forgotten. */
  backupCodes: BackupCode[];
  updatedAt: Date;
  /** Which device set it, for the record. */
  setBy?: string;
}

// Circuit (group of candidates running simultaneously)
export interface Circuit {
  id: string;
  examId: string;
  circuitNumber: number;
  name?: string;
  nameAr?: string;
  examiners: CircuitExaminer[];
  candidateIds: string[];

  /**
   * Circuits sync between devices, so the same rules as exams apply: a
   * removal has to travel as a change, and the merge needs a timestamp to
   * decide which version is newer.
   */
  updatedAt?: Date;
  deleted?: boolean;
  deletedAt?: Date;

  /** As on Candidate: the circuit this duplicate was collapsed into. */
  mergedInto?: string;
}

// Check-in record for circuit assignment
export interface CheckIn {
  id: string;
  examId: string;
  circuitId: string;
  candidateId: string;
  candidateNumber: string;
  candidateName: string;
  checkedInAt: Date;
  checkedInBy: string;        // Device ID or examiner name
  stationsCompleted: string[]; // Station IDs that have been completed
  synced: boolean;
  syncedAt?: Date;

  /** See the note on Circuit — check-ins sync too. */
  updatedAt?: Date;
  deleted?: boolean;
  deletedAt?: Date;
}

// How the examiner established who they were scoring.
//
// Recorded on every evaluation for two reasons: if a mark is ever disputed,
// "scanned" versus "typed by the examiner" is the evidence that settles it;
// and the proportion of manual entries tells you whether the badges are
// actually working in the hall.
export type IdentificationMethod =
  | 'scanned'       // QR badge read by the camera
  | 'typed-id'      // college ID typed in, badge unreadable or missing
  | 'list'          // picked from the roster after a name search
  | 'manual-entry'; // registered on the spot, not on the roster

export const IDENTIFICATION_METHOD_LABELS: Record<IdentificationMethod, string> = {
  'scanned': 'Scanned badge',
  'typed-id': 'College ID typed in',
  'list': 'Chosen from the roster',
  'manual-entry': 'Registered at the station',
};

// Individual score in an evaluation
export interface ItemScore {
  itemId: string;
  score: number;
}

// Evaluation result
export interface Evaluation {
  id: string;
  examId: string;
  circuitId: string;
  candidateId: string;
  stationId: string;
  examinerName: string;
  /** Optional so evaluations recorded before this was tracked still load. */
  identifiedBy?: IdentificationMethod;
  /**
   * Set when the examiner scored a student who was not checked into this
   * circuit — either checked in elsewhere, or not checked in at all. The
   * examiner is warned and can override; this is the trace it leaves, so an
   * admin can review those marks rather than never learning of them.
   */
  scoredOutsideCircuit?: boolean;

  /**
   * The mark this one was entered to replace.
   *
   * Set when the examiner was shown an existing mark for this student at this
   * station and chose to score again anyway. A mark is write-once in the
   * security rules and can never be overwritten, so correcting one means adding
   * another — and without this field the result is two marks with nothing to
   * say which was meant.
   *
   * Its absence is just as meaningful: two marks where neither supersedes the
   * other is a duplicate nobody noticed, and needs a person to decide.
   */
  supersedes?: string;
  scores: ItemScore[];
  globalRating?: number; // 0-4
  notes: string;
  startTime: Date;
  endTime?: Date;
  totalScore: number;
  maxPossibleScore: number;
  synced: boolean;
  syncedAt?: Date;
}

// Global rating labels
export const GLOBAL_RATING_LABELS = {
  0: 'Clear fail',
  1: 'Borderline',
  2: 'Pass',
  3: 'Good pass',
  4: 'Excellent',
} as const;

export const GLOBAL_RATING_LABELS_AR = {
  0: 'رسوب واضح',
  1: 'حدّي',
  2: 'ناجح',
  3: 'ناجح جيد',
  4: 'ممتاز',
} as const;

// Scoring Presets - Common patterns found in OSCE stations
export const SCORING_PRESETS = {
  // Standard 3-level: [2] [1] [0]
  'standard': {
    label: 'Standard (2/1/0)',
    options: [
      { value: 2, label: 'Competent', labelAr: 'كفء' },
      { value: 1, label: 'Borderline', labelAr: 'حدّي' },
      { value: 0, label: 'Incompetent', labelAr: 'غير كفء' },
    ],
    maxScore: 2,
  },
  // Higher weight 3-level: [3] [1] [0]
  'weighted-3': {
    label: 'Weighted (3/1/0)',
    options: [
      { value: 3, label: 'Competent', labelAr: 'كفء' },
      { value: 1, label: 'Borderline', labelAr: 'حدّي' },
      { value: 0, label: 'Incompetent', labelAr: 'غير كفء' },
    ],
    maxScore: 3,
  },
  // Binary pass/fail: [1] [0]
  'binary': {
    label: 'Binary (1/0)',
    options: [
      { value: 1, label: 'Done', labelAr: 'تم' },
      { value: 0, label: 'Not done', labelAr: 'لم يتم' },
    ],
    maxScore: 1,
  },
  // Binary with higher weight: [2] [0]
  'binary-2': {
    label: 'Binary (2/0)',
    options: [
      { value: 2, label: 'Done', labelAr: 'تم' },
      { value: 0, label: 'Not done', labelAr: 'لم يتم' },
    ],
    maxScore: 2,
  },
  // 4-level scale: [4] [3] [2] [1] [0]
  'detailed-4': {
    label: 'Detailed (4/3/2/1/0)',
    options: [
      { value: 4, label: 'Excellent', labelAr: 'ممتاز' },
      { value: 3, label: 'Good', labelAr: 'جيد' },
      { value: 2, label: 'Adequate', labelAr: 'مقبول' },
      { value: 1, label: 'Poor', labelAr: 'ضعيف' },
      { value: 0, label: 'Not done', labelAr: 'لم يتم' },
    ],
    maxScore: 4,
  },
  // Flexible borderline: [3] [2] [1] [0]
  'flexible-3': {
    label: 'Flexible (3/2/1/0)',
    options: [
      { value: 3, label: 'Competent', labelAr: 'كفء' },
      { value: 2, label: 'Borderline+', labelAr: 'حدّي+' },
      { value: 1, label: 'Borderline-', labelAr: 'حدّي-' },
      { value: 0, label: 'Incompetent', labelAr: 'غير كفء' },
    ],
    maxScore: 3,
  },
} as const;

export type ScoringPresetKey = keyof typeof SCORING_PRESETS;

// Legacy exports for backward compatibility
export const THREE_LEVEL_SCORING: ScoringOption[] = [
  { value: 2, label: 'Competent', labelAr: 'كفء' },
  { value: 1, label: 'Borderline', labelAr: 'حدّي' },
  { value: 0, label: 'Incompetent', labelAr: 'غير كفء' },
];
export const TWO_LEVEL_SCORING: ScoringOption[] = [
  { value: 1, label: 'Pass', labelAr: 'ناجح' },
  { value: 0, label: 'Fail', labelAr: 'راسب' },
];

// Exam session (active examination state)
export interface ExamSession {
  id: string;
  examId: string;
  circuitId: string;
  stationId: string;
  examinerName: string;
  startedAt: Date;
  isActive: boolean;
}

// App settings
export interface AppSettings {
  language: 'en' | 'ar';
  autoSync: boolean;
  soundAlerts: boolean;
  timerWarningSeconds: number;
}

// Sync status
export interface SyncStatus {
  isOnline: boolean;
  lastSyncAt?: Date;
  pendingCount: number;
  isSyncing: boolean;
}
