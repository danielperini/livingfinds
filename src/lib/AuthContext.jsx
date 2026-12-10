import React, { createContext, useState, useContext, useEffect } from 'react';
import { base44 } from '@/api/base44Client';
import { appParams } from '@/lib/app-params';

const AuthContext = createContext();
const storage = typeof window === 'undefined' ? null : window.localStorage;

function getSafeLoginReturnPath() {
  if (typeof window === 'undefined') return '/analytics';
  const { pathname, search, hash } = window.location;
  if (pathname === '/login' || pathname.startsWith('/login/')) return '/analytics';
  return `${pathname}${search}${hash}`;
}

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoadingAuth, setIsLoadingAuth] = useState(true);
  const [isLoadingPublicSettings, setIsLoadingPublicSettings] = useState(true);
  const [authError, setAuthError] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [appPublicSettings] = useState(null);

  const isPublicAuthRoute = typeof window !== 'undefined' &&
    ['/login', '/register', '/forgot-password', '/reset-password'].includes(window.location.pathname);

  useEffect(() => {
    if (isPublicAuthRoute) {
      setIsLoadingPublicSettings(false);
      if (appParams.token) checkUserAuth();
      else {
        setIsLoadingAuth(false);
        setIsAuthenticated(false);
        setAuthChecked(true);
      }
      return;
    }
    checkAppState();
  }, [isPublicAuthRoute]);

  const checkAppState = async () => {
    try {
      // Public settings belong to the Base44 hosted bootstrap and are not an
      // authentication dependency in the self-hosted app. Calling them here
      // is what sent unauthenticated browsers to api.base44.app and could
      // leave the dashboard in a loading state after a 401.
      setIsLoadingPublicSettings(false);
      setAuthError(null);

      // A signed-out visitor must be released to the local login form without
      // waiting for any Base44 public-settings request.
      if (!appParams.token) {
        setIsLoadingAuth(false);
        setIsAuthenticated(false);
        setAuthChecked(true);
        return;
      }

      await checkUserAuth();
    } catch (error) {
      setAuthError({ type: 'unknown', message: error.message || 'An unexpected error occurred' });
      setIsLoadingAuth(false);
    }
  };

  const checkUserAuth = async () => {
    try {
      setIsLoadingAuth(true);
      const currentUser = await base44.auth.me();

      setUser(currentUser);
      setIsAuthenticated(true);
      setAuthError(null);
      setAuthChecked(true);
    } catch (error) {
      setIsAuthenticated(false);
      setAuthChecked(true);
      if (error.status === 401 || error.status === 403) {
        setAuthError({ type: 'auth_required', message: 'Authentication required' });
      }
    } finally {
      setIsLoadingAuth(false);
    }
  };

  const logout = (shouldRedirect = true) => {
    setUser(null);
    setIsAuthenticated(false);
    storage?.removeItem('base44_access_token');
    storage?.removeItem('base44_refresh_token');
    fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    if (shouldRedirect) {
      window.location.assign(`/login?returnTo=${encodeURIComponent(getSafeLoginReturnPath())}`);
    }
  };

  const navigateToLogin = () => {
    window.location.assign(`/login?returnTo=${encodeURIComponent(getSafeLoginReturnPath())}`);
  };

  return (
    <AuthContext.Provider value={{
      user,
      isAuthenticated,
      isLoadingAuth,
      isLoadingPublicSettings,
      authError,
      appPublicSettings,
      authChecked,
      logout,
      navigateToLogin,
      checkUserAuth,
      checkAppState,
    }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
};
