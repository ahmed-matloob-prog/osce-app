import { useEffect, useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { initSyncListeners } from './stores/syncStore';
import { useDeviceStore, homeRouteFor, isRouteAllowed } from './stores/deviceStore';

// Import i18n (must be before components that use it)
import './i18n';

// Pages
import Dashboard from './pages/Dashboard';
import Exams from './pages/Exams';
import ExamBuilder from './pages/ExamBuilder';
import Candidates from './pages/Candidates';
import Reports from './pages/Reports';
import Settings from './pages/Settings';
import SessionSetup from './pages/SessionSetup';
import ActiveExam from './pages/ActiveExam';
import CheckIn from './pages/CheckIn';

// Layout
import Layout from './components/ui/Layout';
import RoleGate from './components/RoleGate';
import StationCardLanding from './components/StationCardLanding';
import ClearedScreen from './components/ClearedScreen';
import { parseCard, isDeviceCleared, forgetDeviceCleared } from './utils/stationCard';
import { setCardScope } from './db/sync';

/**
 * Read once, at load. A scanned card is a full page load of /station?…, and the
 * in-app scanner navigates there too, so there is no need to watch for it.
 */
const CARD_AT_START = parseCard(window.location.href);

/**
 * A cleared device stays cleared — no sync, so nothing comes back down — until
 * somebody scans a card or chooses to set it up again.
 */
if (CARD_AT_START) forgetDeviceCleared();

// Until the card is dealt with, sync only what that station needs: its exam
// and its circuit. The first sync on a fresh phone starts before the card
// screen does, and used to download every student of every exam.
if (CARD_AT_START) {
  setCardScope({ examId: CARD_AT_START.examId, circuitNumber: CARD_AT_START.circuitNumber });
}
const CLEARED_AT_START = isDeviceCleared();

/**
 * Keep a pinned device on its own screens.
 *
 * A rail, not a lock — see the note in deviceStore. It stops an examiner
 * wandering into the roster while holding a tablet in one hand; it is not what
 * keeps one stage's marks away from another stage's admin.
 */
function DeviceRouteGuard({ children }: { children: React.ReactNode }) {
  const assignment = useDeviceStore((s) => s.assignment);
  const { pathname } = useLocation();

  if (isRouteAllowed(assignment, pathname)) return <>{children}</>;
  return <Navigate to={homeRouteFor(assignment)} replace />;
}

function App() {
  const reconcile = useDeviceStore((s) => s.reconcile);
  const role = useDeviceStore((s) => s.assignment.role);
  const [card, setCard] = useState(CARD_AT_START);

  // Initialize sync listeners on mount
  useEffect(() => {
    if (!CLEARED_AT_START) initSyncListeners();
  }, []);

  // A pinned circuit can lose a merge while the tablet is closed, so check on
  // every start rather than only when the assignment is made.
  useEffect(() => {
    reconcile();
  }, [reconcile]);

  if (CLEARED_AT_START) return <ClearedScreen />;

  // A station card outranks the chooser and an existing pinning alike: it is
  // the one way onto a station that needs no PIN.
  if (card) {
    return (
      <StationCardLanding
        card={card}
        onDone={() => {
          window.history.replaceState(null, '', '/');
          setCardScope(null);
          setCard(null);
        }}
      />
    );
  }

  // Nothing at all until somebody says what this tablet is for. Rendered
  // outside the router on purpose: there is no URL that gets past it.
  if (role === 'unset') return <RoleGate />;

  return (
    <BrowserRouter>
      <Layout>
        <DeviceRouteGuard>
        <Routes>
          {/* Main Routes */}
          <Route path="/" element={<Dashboard />} />
          <Route path="/exams" element={<Exams />} />
          <Route path="/exams/new" element={<ExamBuilder />} />
          <Route path="/exams/:id" element={<ExamBuilder />} />
          <Route path="/candidates" element={<Candidates />} />
          <Route path="/reports" element={<Reports />} />
          <Route path="/settings" element={<Settings />} />

          {/* Exam Session Routes */}
          <Route path="/session/setup" element={<SessionSetup />} />
          <Route path="/exam/active" element={<ActiveExam />} />

          {/* Check-In Routes */}
          <Route path="/checkin" element={<CheckIn />} />
          <Route path="/checkin/:examId" element={<CheckIn />} />

          {/* 404 */}
          <Route path="*" element={<div className="p-6 text-center">Page not found</div>} />
        </Routes>
        </DeviceRouteGuard>
      </Layout>
    </BrowserRouter>
  );
}

export default App;
