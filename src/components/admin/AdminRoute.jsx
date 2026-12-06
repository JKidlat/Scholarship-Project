import React, { useState, useEffect } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { getAdminRecord } from '../../services/auth';
import { ShieldAlert, ArrowLeft } from 'lucide-react';
import { Link } from 'react-router-dom';

/**
 * Route guard verifying administrator status strictly against the RLS-protected
 * public.admin_users table (via AuthContext + fresh getAdminRecord verification).
 */
export function AdminRoute({ children }) {
  const { user, isAdmin, loading: authLoading } = useAuth();
  const [adminChecking, setAdminChecking] = useState(true);
  const [isAdminVerified, setIsAdminVerified] = useState(false);
  const location = useLocation();

  useEffect(() => {
    let isMounted = true;

    async function verify() {
      if (authLoading) return;
      if (!user?.id) {
        if (isMounted) {
          setIsAdminVerified(false);
          setAdminChecking(false);
        }
        return;
      }

      // Fast-path when AuthContext already hydrated active adminRecord, while still double-checking DB
      if (isAdmin && isMounted) {
        setIsAdminVerified(true);
      }

      setAdminChecking(!isAdmin);
      try {
        const record = await getAdminRecord(user);
        if (isMounted) {
          setIsAdminVerified(Boolean(record && record.is_active));
        }
      } catch (err) {
        console.error('Admin verification failed:', err);
        if (isMounted) setIsAdminVerified(false);
      } finally {
        if (isMounted) setAdminChecking(false);
      }
    }

    verify();
    return () => {
      isMounted = false;
    };
  }, [user, isAdmin, authLoading]);

  if (authLoading || adminChecking) {
    return (
      <div className="min-h-screen bg-[#050D2B] flex items-center justify-center">
        <div className="text-center space-y-4">
          <div className="w-10 h-10 border-4 border-[#FFC928] border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-sm font-medium text-white/70">Verifying administrator session...</p>
        </div>
      </div>
    );
  }

  if (!user) {
    const requestedPath = `${location.pathname}${location.search || ''}`;
    return <Navigate to={`/admin/login?redirect=${encodeURIComponent(requestedPath)}`} replace />;
  }

  if (!isAdminVerified) {
    return (
      <div className="min-h-screen bg-[#F5F7FC] flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white rounded-3xl border border-[#E4E7EC] p-8 text-center shadow-lg">
          <div className="w-14 h-14 rounded-2xl bg-red-50 border border-red-200 flex items-center justify-center mx-auto mb-5">
            <ShieldAlert className="w-7 h-7 text-red-600" />
          </div>
          <h1 className="font-heading font-extrabold text-xl text-[#101828] mb-2">
            Administrator Access Required
          </h1>
          <p className="text-sm text-[#475467] leading-relaxed mb-6">
            Your account does not have active administrator privileges on this portal. Contact the lead administrator if you need editor or admin access.
          </p>
          <div className="flex flex-col sm:flex-row gap-3 justify-center">
            <Link
              to="/dashboard"
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#050D2B] text-white text-sm font-semibold rounded-xl hover:bg-[#173A8A] transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              Student Dashboard
            </Link>
            <Link
              to="/"
              className="inline-flex items-center justify-center px-5 py-2.5 border border-[#D0D5DD] text-[#344054] text-sm font-semibold rounded-xl hover:bg-[#F5F7FC] transition-colors"
            >
              Public Portal
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return children;
}
