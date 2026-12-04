import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type AppUser = {
  id: number;
  name: string;
  email: string;
  role: "admin" | "operator" | "guardian";
};

type AuthContextValue = {
  user: AppUser | null;
  loading: boolean;
  refresh: () => Promise<AppUser | null>;
  signIn: (email: string, password: string) => Promise<AppUser>;
  register: (name: string, email: string, password: string) => Promise<AppUser>;
  logout: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

async function postAuth(path: string, data?: Record<string, string>) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data ?? {}),
  });
  const payload = await response.json().catch(() => ({})) as { user?: AppUser; error?: string };
  if (!response.ok || !payload.user) throw new Error(payload.error ?? "Could not sign in.");
  return payload.user;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AppUser | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/auth/me");
      if (!response.ok) {
        setUser(null);
        return null;
      }
      const payload = await response.json() as { user: AppUser | null };
      setUser(payload.user);
      return payload.user;
    } catch {
      setUser(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const value = useMemo<AuthContextValue>(() => ({
    user,
    loading,
    refresh,
    signIn: async (email, password) => {
      const next = await postAuth("/api/auth/login", { email, password });
      setUser(next);
      return next;
    },
    register: async (name, email, password) => {
      const next = await postAuth("/api/auth/register", { name, email, password });
      setUser(next);
      return next;
    },
    logout: async () => {
      await fetch("/api/auth/logout", { method: "POST" });
      setUser(null);
    },
  }), [user, loading, refresh]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider.");
  return context;
}
