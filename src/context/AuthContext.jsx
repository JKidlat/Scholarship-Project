import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  registerUser,
  loginUser,
  logoutUser,
  getActiveSession,
  getUserProfile,
  getAdminRecord,
} from '../services/auth';
import { hydrateSavedScholarships } from '../services/savedScholarships';
import { hydrateTrackedApplications } from '../services/trackedApplications';
import { supabase, isSupabaseConfigured } from '../services/supabase';

const AuthContext = createContext({
  user: null,
  profile: null,
  adminRecord: null,
  adminRole: null,
  isAdmin: false,
  isSuperAdmin: false,
  loading: true,
  login: async () => {},
  register: async () => {},
  logout: async () => {},
  refreshSessionData: async () => {},
  updateProfileState: () => {},
});

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [adminRecord, setAdminRecord] = useState(null);
  const [loading, setLoading] = useState(true);

  const hydrateUserData = useCallback(async (sessionUser) => {
    if (!sessionUser?.id) {
      setUser(null);
      setProfile(null);
      setAdminRecord(null);
      return;
    }

    setUser(sessionUser);

    const [profileRes, adminRes] = await Promise.allSettled([
      getUserProfile(sessionUser.id),
      getAdminRecord(sessionUser),
      hydrateSavedScholarships(sessionUser.id),
      hydrateTrackedApplications(sessionUser.id),
    ]);

    if (profileRes.status === 'fulfilled') {
      setProfile(profileRes.value);
    }
    if (adminRes.status === 'fulfilled') {
      setAdminRecord(adminRes.value);
    }
  }, []);

  useEffect(() => {
    let isMounted = true;

    async function init() {
      try {
        if (!isSupabaseConfigured()) {
          if (isMounted) setLoading(false);
          return;
        }
        const session = await getActiveSession();
        if (isMounted) {
          await hydrateUserData(session?.user || null);
        }
      } catch (err) {
        console.error('Session initialization failed:', err);
      } finally {
        if (isMounted) setLoading(false);
      }
    }

    init();

    if (!isSupabaseConfigured()) return undefined;

    const { data: authListener } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!isMounted) return;
      if (event === 'SIGNED_OUT' || !session?.user) {
        setUser(null);
        setProfile(null);
        setAdminRecord(null);
        window.dispatchEvent(new CustomEvent('portal-auth-cleared'));
        setLoading(false);
        return;
      }

      await hydrateUserData(session.user);
      setLoading(false);
    });

    return () => {
      isMounted = false;
      authListener?.subscription?.unsubscribe();
    };
  }, [hydrateUserData]);

  const login = async (emailOrPayload, maybePassword) => {
    const payload =
      typeof emailOrPayload === 'object' && emailOrPayload !== null
        ? emailOrPayload
        : { email: emailOrPayload, password: maybePassword };
    const result = await loginUser(payload);
    await hydrateUserData(result.user);
    return result;
  };

  const register = async (emailOrPayload, maybePassword, maybeFullName, maybeLevel) => {
    const payload =
      typeof emailOrPayload === 'object' && emailOrPayload !== null
        ? emailOrPayload
        : {
            email: emailOrPayload,
            password: maybePassword,
            full_name: maybeFullName,
            current_level: maybeLevel || 'undergraduate',
          };
    const result = await registerUser(payload);
    if (result.session?.user) {
      await hydrateUserData(result.session.user);
    }
    return result;
  };

  const logout = async () => {
    await logoutUser();
    setUser(null);
    setProfile(null);
    setAdminRecord(null);
    window.dispatchEvent(new CustomEvent('portal-auth-cleared'));
  };

  const updateProfileState = (nextProfile) => {
    setProfile(nextProfile);
  };

  const refreshSessionData = async () => {
    const session = await getActiveSession();
    await hydrateUserData(session?.user || null);
  };

  const adminRole = adminRecord?.is_active ? adminRecord.role : null;
  const isAdmin = Boolean(adminRole);
  const isSuperAdmin = adminRole === 'super_admin';

  return (
    <AuthContext.Provider
      value={{
        user,
        profile,
        adminRecord,
        adminRole,
        isAdmin,
        isSuperAdmin,
        loading,
        login,
        register,
        logout,
        refreshSessionData,
        updateProfileState,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
