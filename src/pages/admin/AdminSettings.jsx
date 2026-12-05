import React, { useState, useEffect } from 'react';
import { Button } from '../../components/common/Button';
import { Save, CheckCircle2, Shield, Settings2, AlertCircle, RefreshCw } from 'lucide-react';
import {
  getSiteSettings,
  upsertSiteSetting,
  getStorageCleanupQueue,
  runStorageCleanupNow,
} from '../../services/settings';
import { useAuth } from '../../context/AuthContext';

export default function AdminSettings() {
  const { isSuperAdmin } = useAuth();
  const [settings, setSettings] = useState({
    siteName: 'Ghana Scholarship Portal',
    tagline: 'Verified Scholarships & Financial Aid for Ghanaian Students',
    contactEmail: 'support@ghanascholarshipportal.org',
    supportPhone: '+233 30 200 0000',
    maintenanceMode: false,
    autoVerifyWhitelisted: true,
    notifyOnNewSubmission: true,
  });

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [cleanupItems, setCleanupItems] = useState([]);
  const [runningCleanup, setRunningCleanup] = useState(false);
  const [cleanupResult, setCleanupResult] = useState('');

  async function loadAllSettings() {
    setLoading(true);
    setError('');
    try {
      const [rows, queueRows] = await Promise.all([
        getSiteSettings(),
        getStorageCleanupQueue().catch(() => []),
      ]);
      const identity = rows.find((r) => r.key === 'portal_identity')?.value || {};
      const flags = rows.find((r) => r.key === 'feature_flags')?.value || {};
      setSettings((prev) => ({
        ...prev,
        ...identity,
        maintenanceMode: Boolean(flags.maintenanceMode ?? prev.maintenanceMode),
        autoVerifyWhitelisted: Boolean(flags.autoVerifyWhitelisted ?? prev.autoVerifyWhitelisted),
        notifyOnNewSubmission: Boolean(flags.notifyOnNewSubmission ?? prev.notifyOnNewSubmission),
      }));
      setCleanupItems(queueRows || []);
    } catch (err) {
      setError(err.message || 'Failed to load site settings from PostgreSQL.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadAllSettings();
  }, []);

  function handleChange(e) {
    const { name, value, type, checked } = e.target;
    setSettings((prev) => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value,
    }));
  }

  async function handleSave(e) {
    e.preventDefault();
    if (!isSuperAdmin) {
      setError('Only active Super Administrators may modify platform settings.');
      return;
    }
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      await Promise.all([
        upsertSiteSetting(
          'portal_identity',
          {
            siteName: settings.siteName,
            tagline: settings.tagline,
            contactEmail: settings.contactEmail,
            supportPhone: settings.supportPhone,
          },
          true
        ),
        upsertSiteSetting(
          'feature_flags',
          {
            maintenanceMode: settings.maintenanceMode,
            autoVerifyWhitelisted: settings.autoVerifyWhitelisted,
            notifyOnNewSubmission: settings.notifyOnNewSubmission,
          },
          true
        ),
      ]);
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (err) {
      setError(err.message || 'Failed to save platform settings.');
    } finally {
      setSaving(false);
    }
  }

  async function handleRunCleanup() {
    setRunningCleanup(true);
    setCleanupResult('');
    try {
      const res = await runStorageCleanupNow();
      setCleanupResult(
        `Processed ${res?.processed || 0} item(s): ${res?.resolved || 0} resolved, ${res?.sweptPendingLogos || 0} stale logos swept.`
      );
      await loadAllSettings();
    } catch (err) {
      setCleanupResult(err.message || 'Cleanup run failed.');
    } finally {
      setRunningCleanup(false);
    }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold font-heading text-navy-deep">Platform Settings</h1>
        <p className="text-sm text-slate-500 mt-1">Configure site details, contact points, and automation preferences.</p>
      </div>

      {saved && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-xl flex items-center gap-3 text-emerald-800 text-sm">
          <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0" />
          <span>Settings saved to PostgreSQL successfully!</span>
        </div>
      )}

      {error && (
        <div className="p-4 bg-rose-50 border border-rose-200 rounded-xl flex items-center gap-3 text-rose-800 text-sm">
          <AlertCircle className="w-5 h-5 text-rose-600 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {!isSuperAdmin && !loading && (
        <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800">
          Read-only view: Only active Super Administrators can save changes to platform settings.
        </div>
      )}

      <form onSubmit={handleSave} className="bg-white rounded-xl border border-slate-200/80 p-6 md:p-8 space-y-8 shadow-sm">
        {/* Brand identity */}
        <div className="space-y-4">
          <h2 className="text-base font-bold text-navy-deep border-b pb-2 flex items-center gap-2">
            <Settings2 className="w-4 h-4 text-royal" />
            General Information
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                Site Name
              </label>
              <input
                type="text"
                name="siteName"
                value={settings.siteName}
                onChange={handleChange}
                className="w-full px-4 py-2.5 rounded-lg border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-royal/20 focus:border-royal"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                Contact Email
              </label>
              <input
                type="email"
                name="contactEmail"
                value={settings.contactEmail}
                onChange={handleChange}
                className="w-full px-4 py-2.5 rounded-lg border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-royal/20 focus:border-royal"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
              Portal Tagline
            </label>
            <input
              type="text"
              name="tagline"
              value={settings.tagline}
              onChange={handleChange}
              className="w-full px-4 py-2.5 rounded-lg border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-royal/20 focus:border-royal"
            />
          </div>
        </div>

        {/* System & Maintenance */}
        <div className="space-y-4">
          <h2 className="text-base font-bold text-navy-deep border-b pb-2 flex items-center gap-2">
            <Shield className="w-4 h-4 text-royal" />
            System Controls & Quality
          </h2>

          <div className="space-y-3">
            <label className="flex items-start gap-3 p-3 bg-slate-50 rounded-lg cursor-pointer">
              <input
                type="checkbox"
                name="maintenanceMode"
                checked={settings.maintenanceMode}
                onChange={handleChange}
                className="w-4 h-4 text-royal rounded border-slate-300 focus:ring-royal mt-0.5"
              />
              <div>
                <span className="text-sm font-semibold text-navy-deep block">Maintenance Mode</span>
                <span className="text-xs text-slate-500">
                  Temporarily display a maintenance notice for non-admin visitors.
                </span>
              </div>
            </label>

            <label className="flex items-start gap-3 p-3 bg-slate-50 rounded-lg cursor-pointer">
              <input
                type="checkbox"
                name="autoVerifyWhitelisted"
                checked={settings.autoVerifyWhitelisted}
                onChange={handleChange}
                className="w-4 h-4 text-royal rounded border-slate-300 focus:ring-royal mt-0.5"
              />
              <div>
                <span className="text-sm font-semibold text-navy-deep block">Automatic Whitelist Verification</span>
                <span className="text-xs text-slate-500">
                  Automatically mark opportunities from recognized public universities (UG, KNUST, UCC) as verified upon import.
                </span>
              </div>
            </label>
          </div>
        </div>

        <div className="pt-4 border-t flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="text-xs text-slate-500">
            Storage cleanup queue: <strong>{cleanupItems.filter((i) => i.status === 'pending').length}</strong> pending /{' '}
            <strong>{cleanupItems.filter((i) => i.status === 'dead_letter').length}</strong> dead-letter
            {cleanupResult && <span className="ml-2 text-royal font-medium">({cleanupResult})</span>}
          </div>
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="outline"
              onClick={handleRunCleanup}
              disabled={runningCleanup}
              className="flex items-center gap-1.5"
            >
              <RefreshCw className={`w-4 h-4 ${runningCleanup ? 'animate-spin' : ''}`} />
              <span>{runningCleanup ? 'Cleaning...' : 'Run Storage Cleanup'}</span>
            </Button>
            <Button type="submit" variant="primary" disabled={saving || !isSuperAdmin} className="flex items-center gap-2">
              <Save className="w-4 h-4" />
              <span>{saving ? 'Saving...' : 'Save Preferences'}</span>
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

export { AdminSettings };
