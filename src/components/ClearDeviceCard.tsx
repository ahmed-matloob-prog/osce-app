import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSyncStore } from '../stores/syncStore';
import { getActiveSession, getUnsyncedEvaluations } from '../db/schema';
import { downloadBackup } from '../services/backupExporter';
import { markDeviceForClearing } from '../utils/stationCard';
import { registrationsNotInCloud, sendMarksDirectly } from '../db/sync';

/**
 * The way off a station at the end of the day, for an examiner's own phone.
 *
 * Every device holds the exam and its roster so it can work offline. On a
 * college tablet that stays in the building; on a personal phone it goes home.
 * This removes all of it — and refuses while a single mark, or a student
 * registered here, has not reached the cloud, because on this device they
 * exist nowhere else.
 */
export default function ClearDeviceCard() {
  const { t } = useTranslation();
  const { pendingCount, isOnline, isSyncing, syncNow, updatePendingCount, lastSyncAt, syncError } = useSyncStore();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  // Students registered at this station that the cloud does not hold yet,
  // checked with the cloud directly after every sync.
  const [unsentStudents, setUnsentStudents] = useState(0);
  const [sendingDirect, setSendingDirect] = useState(false);

  useEffect(() => {
    updatePendingCount();
  }, [updatePendingCount]);

  useEffect(() => {
    let live = true;
    registrationsNotInCloud()
      .then((missing) => { if (live) setUnsentStudents(missing.length); })
      .catch(() => {});
    return () => { live = false; };
  }, [lastSyncAt, isSyncing, isOnline]);

  const clear = async () => {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      // One last attempt, then count again from the database rather than
      // trusting the number on screen.
      if (isOnline) await syncNow();
      const unsent = (await getUnsyncedEvaluations()).length;
      if (unsent > 0) {
        await updatePendingCount();
        setMessage(t('clear.stillUnsent', { count: unsent }));
        return;
      }
      const students = (await registrationsNotInCloud()).length;
      setUnsentStudents(students);
      if (students > 0) {
        setMessage(t('clear.stillUnsentStudents', { count: students }));
        return;
      }
      if (await getActiveSession()) {
        setMessage(t('clear.sessionActive'));
        return;
      }
      if (!window.confirm(t('clear.confirm'))) return;
      markDeviceForClearing();
      window.location.replace('/');
    } finally {
      setBusy(false);
    }
  };

  const blocked = pendingCount > 0 || unsentStudents > 0;

  // The marks go first and straight to the cloud, even while a background
  // sync is still busy downloading — that used to grey this button out for
  // minutes on a slow phone. Then a full sync for anything else.
  const sendNow = async () => {
    if (sendingDirect) return;
    setSendingDirect(true);
    try {
      const unsent = await getUnsyncedEvaluations();
      if (unsent.length > 0) await sendMarksDirectly(unsent);
      await updatePendingCount();
    } finally {
      setSendingDirect(false);
    }
    if (!useSyncStore.getState().isSyncing) await syncNow();
  };

  return (
    <div className="mt-6 bg-white rounded-2xl border border-gray-200 p-5 text-left">
      <h2 className="font-semibold text-gray-900">{t('clear.title')}</h2>
      <p className="text-sm text-gray-500 mt-1">{t('clear.body')}</p>

      {blocked ? (
        <div className="mt-3 text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-1">
          {pendingCount > 0 && <p>{t('clear.unsent', { count: pendingCount })}</p>}
          {unsentStudents > 0 && <p>{t('clear.unsentStudents', { count: unsentStudents })}</p>}
          {/* Why the last send failed — on a station there is no other
              screen that says, and without it nobody can tell a dead
              connection from a refusal. */}
          {syncError && !isSyncing && (
            <p className="text-xs text-amber-800 break-words pt-1">{t('clear.lastTry', { error: syncError })}</p>
          )}
        </div>
      ) : (
        <p className="mt-3 text-sm text-green-800 bg-green-50 border border-green-200 rounded-lg p-3">
          {t('clear.allSent')}
        </p>
      )}

      {message && <p className="mt-3 text-sm text-red-700">{message}</p>}

      <div className="mt-4 flex flex-wrap gap-2">
        {blocked && (
          <button
            onClick={() => void sendNow()}
            disabled={!isOnline || sendingDirect}
            className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-gray-300 text-white text-sm font-medium"
          >
            {isSyncing || sendingDirect ? t('clear.sending') : t('clear.sendNow')}
          </button>
        )}
        <button
          onClick={() => downloadBackup().catch((e) => console.error('Backup failed:', e))}
          className="px-4 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 text-sm font-medium"
        >
          {t('clear.backup')}
        </button>
        <button
          onClick={clear}
          disabled={blocked || busy}
          className="px-4 py-2 rounded-lg border border-red-200 text-red-700 hover:bg-red-50 disabled:text-gray-400 disabled:border-gray-200 disabled:hover:bg-transparent text-sm font-medium"
        >
          {t('clear.action')}
        </button>
      </div>
    </div>
  );
}
