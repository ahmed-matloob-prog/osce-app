import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  getFirestore,
  enableIndexedDbPersistence,
  connectFirestoreEmulator,
  type Firestore,
} from 'firebase/firestore';
import { getAuth, signInAnonymously, connectAuthEmulator, type Auth } from 'firebase/auth';

// Firebase configuration
// Replace these values with your Firebase project config
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || '',
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || '',
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || '',
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || '',
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '',
  appId: import.meta.env.VITE_FIREBASE_APP_ID || '',
};

let app: FirebaseApp | null = null;
let firestore: Firestore | null = null;
let auth: Auth | null = null;

/**
 * The project id used by .env.test. A build carrying it must never reach the
 * network — that file exists so browser-driven tests and local demos cannot
 * write into the real project, which is exactly what happens if you build
 * with the live .env and then drive the result.
 */
const TEST_PROJECT_ID = 'test-project';

/**
 * Check if Firebase is configured
 */
export function isFirebaseConfigured(): boolean {
  if (firebaseConfig.projectId === TEST_PROJECT_ID) return false;
  return Boolean(firebaseConfig.projectId && firebaseConfig.apiKey);
}

/**
 * Initialize Firebase app and Firestore
 */
export async function initializeFirebase(): Promise<{
  app: FirebaseApp;
  firestore: Firestore;
} | null> {
  // Check if already initialized
  if (app && firestore) {
    return { app, firestore };
  }

  // Check if configuration is available
  if (!isFirebaseConfigured()) {
    console.warn(
      'Firebase not configured. Add VITE_FIREBASE_* environment variables to enable cloud sync.'
    );
    return null;
  }

  try {
    // Initialize Firebase
    app = initializeApp(firebaseConfig);
    firestore = getFirestore(app);

    // Local Firestore emulator, for exercising sync without touching a real
    // project. Sync is the one area that cannot be tested offline, and testing
    // it against production is how test data reached the live database before.
    if (import.meta.env.VITE_FIREBASE_EMULATOR === '1') {
      connectFirestoreEmulator(firestore, '127.0.0.1', 8080);
      console.info('Firestore: using local emulator on 127.0.0.1:8080');
    }

    // Enable offline persistence for Firestore
    try {
      await enableIndexedDbPersistence(firestore);
      console.log('Firestore offline persistence enabled');
    } catch (err: unknown) {
      const error = err as { code?: string };
      if (error.code === 'failed-precondition') {
        // Multiple tabs open, persistence can only be enabled in one tab at a time
        console.warn(
          'Firestore persistence unavailable: multiple tabs open'
        );
      } else if (error.code === 'unimplemented') {
        // The current browser doesn't support persistence
        console.warn(
          'Firestore persistence not supported in this browser'
        );
      }
    }

    auth = getAuth(app);
    if (import.meta.env.VITE_FIREBASE_EMULATOR === '1') {
      connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    }
    await ensureSignedIn();

    console.log('Firebase initialized successfully');
    return { app, firestore };
  } catch (error) {
    console.error('Failed to initialize Firebase:', error);
    return null;
  }
}

/**
 * Sign this device in anonymously.
 *
 * The app has no user accounts, so there is nothing to log in with — but the
 * security rules need *something* to distinguish a request made by the app
 * from an arbitrary request made against the project. An anonymous session
 * gives every device a uid and lets the rules require `request.auth != null`.
 *
 * This is a bar, not a wall: anyone can obtain an anonymous session too. It
 * stops casual access to a wide-open database, and it is what makes the
 * hardened rules deployable at all. Real access control needs real accounts.
 *
 * Deliberately tolerant of failure. If Anonymous sign-in has not been enabled
 * in the Firebase console yet, this logs and carries on rather than taking
 * sync down with it — so the app keeps working both before and after the
 * console setting is turned on.
 */
export async function ensureSignedIn(): Promise<boolean> {
  if (!auth) return false;
  if (auth.currentUser) return true;

  try {
    await signInAnonymously(auth);
    return true;
  } catch (error) {
    console.warn(
      'Anonymous sign-in failed. Enable Authentication → Sign-in method → ' +
        'Anonymous in the Firebase console. Sync will still work while the ' +
        'permissive rules are in place.',
      error
    );
    return false;
  }
}

/**
 * Get Firestore instance
 */
export function getFirestoreInstance(): Firestore | null {
  return firestore;
}

/**
 * Get the current anonymous user id, if signed in
 */
export function getCurrentUid(): string | null {
  return auth?.currentUser?.uid ?? null;
}

/**
 * Which of these documents the cloud holds, asked by an ordinary HTTPS
 * request rather than through the Firestore SDK's streaming connection.
 *
 * On some phone connections the SDK's upload reaches the cloud but its
 * acknowledgement does not come back in time, so the phone went on calling a
 * mark unsent that was already safe. A plain request/response is not held up
 * the same way. Returns the ids found; an empty set if it cannot ask.
 */
export async function documentsInCloud(
  collection: string,
  ids: string[],
  timeoutMs: number
): Promise<Set<string>> {
  const found = new Set<string>();
  if (ids.length === 0 || !isFirebaseConfigured()) return found;
  const database = `projects/${firebaseConfig.projectId}/databases/(default)`;
  const root = import.meta.env.VITE_FIREBASE_EMULATOR === '1'
    ? 'http://127.0.0.1:8080'
    : 'https://firestore.googleapis.com';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const token = await restToken(timeoutMs);
    if (!token) return found;
    for (let i = 0; i < ids.length; i += 100) {
      const res = await fetch(`${root}/v1/${database}/documents:batchGet`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          documents: ids.slice(i, i + 100).map((id) => `${database}/documents/${collection}/${id}`),
          mask: { fieldPaths: ['examId'] },
        }),
        signal: controller.signal,
      });
      if (!res.ok) break;
      for (const entry of (await res.json()) as Array<{ found?: { name?: string } }>) {
        const name = entry.found?.name;
        if (name) found.add(name.slice(name.lastIndexOf('/') + 1));
      }
    }
  } catch {
    // Offline, too slow or refused: report what was confirmed so far.
  } finally {
    clearTimeout(timer);
  }
  return found;
}

/**
 * These documents, whole, read by an ordinary HTTPS request. Returns the
 * ones found (as plain data, timestamps as Dates); an empty list if the cloud
 * cannot be asked.
 */
export async function readDocumentsDirectly(
  collection: string,
  ids: string[],
  timeoutMs: number
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  if (ids.length === 0 || !isFirebaseConfigured()) return out;
  const database = `projects/${firebaseConfig.projectId}/databases/(default)`;
  const root = import.meta.env.VITE_FIREBASE_EMULATOR === '1'
    ? 'http://127.0.0.1:8080'
    : 'https://firestore.googleapis.com';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const token = await restToken(timeoutMs);
    if (!token) return out;
    for (let i = 0; i < ids.length; i += 100) {
      const res = await fetch(`${root}/v1/${database}/documents:batchGet`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          documents: ids.slice(i, i + 100).map((id) => `${database}/documents/${collection}/${id}`),
        }),
        signal: controller.signal,
      });
      if (!res.ok) break;
      for (const entry of (await res.json()) as Array<{ found?: { fields?: Record<string, Record<string, unknown>> } }>) {
        if (entry.found) out.push(fromRestValue({ mapValue: { fields: entry.found.fields ?? {} } }) as Record<string, unknown>);
      }
    }
  } catch {
    // Offline, too slow or refused: return what was read so far.
  } finally {
    clearTimeout(timer);
  }
  return out;
}

/** A Firestore REST value, as plain data. Timestamps become Dates. */
function fromRestValue(value: Record<string, unknown>): unknown {
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('timestampValue' in value) return new Date(value.timestampValue as string);
  if ('nullValue' in value) return null;
  if ('arrayValue' in value) {
    const values = (value.arrayValue as { values?: Record<string, unknown>[] }).values ?? [];
    return values.map(fromRestValue);
  }
  if ('mapValue' in value) {
    const fields = (value.mapValue as { fields?: Record<string, Record<string, unknown>> }).fields ?? {};
    return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fromRestValue(v)]));
  }
  return undefined;
}

/**
 * Documents whose `field` equals `value`, asked by an ordinary HTTPS request.
 *
 * For a station phone looking up one student it does not hold — it downloads
 * only its own circuit. A plain request answers in one round trip even on a
 * connection where the SDK's streaming reads crawl. Returns null when the
 * cloud cannot be asked (offline, too slow, refused), so the caller can say
 * so rather than claim the student does not exist.
 */
export async function queryCloudByField(
  collection: string,
  field: string,
  value: string,
  timeoutMs: number
): Promise<Record<string, unknown>[] | null> {
  if (!isFirebaseConfigured()) return null;
  const database = `projects/${firebaseConfig.projectId}/databases/(default)`;
  const root = import.meta.env.VITE_FIREBASE_EMULATOR === '1'
    ? 'http://127.0.0.1:8080'
    : 'https://firestore.googleapis.com';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const token = await restToken(timeoutMs);
    if (!token) return null;
    const res = await fetch(`${root}/v1/${database}/documents:runQuery`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: collection }],
          where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } },
          limit: 10,
        },
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ document?: { fields?: Record<string, Record<string, unknown>> } }>;
    return rows
      .filter((r) => r.document)
      .map((r) => fromRestValue({ mapValue: { fields: r.document!.fields ?? {} } }) as Record<string, unknown>);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── Writing by plain HTTPS ───────────────────────────────────────────────────
//
// On an iPhone the SDK's streaming connection can stop working altogether —
// Safari drops the database connection under it when the app goes to the
// background — and a mark then never leaves the phone, however often the
// examiner presses Send now (rehearsal, 29 Nov 2026). Ordinary requests are
// not affected, so marks go up this way first and the SDK is the fallback.

const isEmulator = () => import.meta.env.VITE_FIREBASE_EMULATOR === '1';

/** A session made by plain HTTPS when the SDK's own sign-in is unavailable. */
let restSession: { token: string; expires: number } | null = null;

/** An ID token for a plain request, or null if none can be had in time. */
async function restToken(timeoutMs: number): Promise<string | null> {
  const user = auth?.currentUser;
  if (user) {
    const token = await Promise.race([
      user.getIdToken(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]).catch(() => null);
    if (token) return token;
  }
  if (restSession && restSession.expires > Date.now()) return restSession.token;
  if (!firebaseConfig.apiKey) return null;
  const host = isEmulator()
    ? 'http://127.0.0.1:9099/identitytoolkit.googleapis.com'
    : 'https://identitytoolkit.googleapis.com';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${host}/v1/accounts:signUp?key=${firebaseConfig.apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ returnSecureToken: true }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const session = (await res.json()) as { idToken?: string; expiresIn?: string };
    if (!session.idToken) return null;
    restSession = {
      token: session.idToken,
      expires: Date.now() + (Number(session.expiresIn) || 3600) * 1000 - 5 * 60_000,
    };
    return session.idToken;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Plain data as a Firestore REST value, encoded as the SDK would encode it. */
function toRestValue(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && !Object.is(value, -0)
      ? { integerValue: String(value) }
      : { doubleValue: Number.isFinite(value) ? value : 'NaN' };
  }
  const asDate =
    value instanceof Date ? value
    : typeof (value as { toDate?: unknown }).toDate === 'function' ? (value as { toDate(): Date }).toDate()
    : null;
  if (asDate) return isNaN(asDate.getTime()) ? { nullValue: null } : { timestampValue: asDate.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toRestValue) } };
  if (typeof value === 'object') {
    return {
      mapValue: {
        fields: Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => [k, toRestValue(v)])
        ),
      },
    };
  }
  return { nullValue: null };
}

/**
 * Write whole documents by plain HTTPS, each on its own (one refusal does not
 * hold back the rest). `serverTimeField` is stamped with the cloud's clock.
 *
 * Returns the ids written and the ids the cloud refused. Ids in neither list
 * did not get an answer — offline, too slow, or no session.
 */
export async function writeDocumentsDirectly(
  collection: string,
  docs: Array<{ id: string; data: Record<string, unknown> }>,
  serverTimeField: string | null,
  timeoutMs: number
): Promise<{ written: string[]; refused: string[] }> {
  const written: string[] = [];
  const refused: string[] = [];
  if (docs.length === 0 || !isFirebaseConfigured()) return { written, refused };
  const database = `projects/${firebaseConfig.projectId}/databases/(default)`;
  const root = isEmulator() ? 'http://127.0.0.1:8080' : 'https://firestore.googleapis.com';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const token = await restToken(timeoutMs);
    if (!token) return { written, refused };
    // documents:commit is what the SDK itself sends; it is all-or-nothing, so
    // a group the cloud refuses is tried again one document at a time.
    // (batchWrite would answer per document, but needs a server account.)
    const commit = async (group: typeof docs): Promise<'written' | 'refused' | 'no answer'> => {
      const res = await fetch(`${root}/v1/${database}/documents:commit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: group.map((d) => ({
            update: {
              name: `${database}/documents/${collection}/${d.id}`,
              fields: (toRestValue(d.data).mapValue as { fields: Record<string, unknown> }).fields,
            },
            ...(serverTimeField
              ? { updateTransforms: [{ fieldPath: serverTimeField, setToServerValue: 'REQUEST_TIME' }] }
              : {}),
          })),
        }),
        signal: controller.signal,
      });
      if (res.ok) return 'written';
      const why = (await res.text()).slice(0, 300);
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        console.warn(`Direct write of ${group.length} ${collection} refused: ${res.status} ${why}`);
        return 'refused';
      }
      console.warn(`Direct write of ${collection} got no usable answer: ${res.status} ${why}`);
      return 'no answer';
    };
    for (let i = 0; i < docs.length; i += 100) {
      const group = docs.slice(i, i + 100);
      const outcome = await commit(group);
      if (outcome === 'no answer') break;
      if (outcome === 'written') {
        written.push(...group.map((d) => d.id));
        continue;
      }
      if (group.length === 1) {
        refused.push(group[0].id);
        continue;
      }
      for (const d of group) {
        const single = await commit([d]);
        if (single === 'no answer') return { written, refused };
        (single === 'written' ? written : refused).push(d.id);
      }
    }
  } catch {
    // Offline, too slow: report what was answered so far.
  } finally {
    clearTimeout(timer);
  }
  return { written, refused };
}

/**
 * Get Firebase app instance
 */
export function getFirebaseApp(): FirebaseApp | null {
  return app;
}
