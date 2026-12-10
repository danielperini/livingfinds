import React, { useEffect, useRef, useState } from "react";
import { Lock, Loader2, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { safeReturnTo } from "@/lib/authReturnTo";
import { useAuth } from "@/lib/AuthContext";
import { appParams } from "@/lib/app-params";
import { Navigate } from "react-router-dom";

function clearRecursiveLoginRedirect() {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("from_url");
  if (!fromUrl) return;

  try {
    const target = new URL(fromUrl, window.location.origin);
    const isLoginLoop =
      target.origin === window.location.origin &&
      (target.pathname === "/login" || target.searchParams.has("from_url"));

    if (!isLoginLoop) return;
  } catch {
    // Malformed redirect parameters are removed below.
  }

  url.searchParams.delete("from_url");
  url.searchParams.delete("returnTo");
  window.history.replaceState(
    {},
    document.title,
    `${url.pathname}${url.search ? `?${url.searchParams.toString()}` : ""}${url.hash}`,
  );
}

// Normalize recursive login URLs before the first React effect/paint so the
// auth bootstrap cannot observe and re-emit a nested from_url.
clearRecursiveLoginRedirect();

function postLoginDestination() {
  if (typeof window === "undefined") return "/analytics";
  // app-params removes from_url from the address bar during bootstrap. Keep
  // its already-validated value in memory so a legitimate internal return
  // destination is not lost, while returnTo still takes precedence.
  if (new URLSearchParams(window.location.search).has("returnTo")) {
    return safeReturnTo();
  }
  return appParams.fromUrl || safeReturnTo();
}

export default function Login() {
  const { isAuthenticated, isLoadingAuth, authChecked } = useAuth();
  const openingAudioRef = useRef(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    clearRecursiveLoginRedirect();
  }, []);

  if (isLoadingAuth || !authChecked) return null;
  if (isAuthenticated) return <Navigate to={postLoginDestination()} replace />;

  const playOpeningAudio = async () => {
    const audio = openingAudioRef.current;
    if (!audio) return;
    try {
      audio.currentTime = 0;
      await audio.play();
      await Promise.race([
        new Promise((resolve) => audio.addEventListener("ended", resolve, { once: true })),
        new Promise((resolve) => setTimeout(resolve, 3800)),
      ]);
    } catch {
      // Alguns navegadores bloqueiam reprodução automática. O áudio é um
      // complemento da entrada e nunca deve impedir ou atrasar o acesso.
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (!res.ok || !data.token) {
        throw new Error(data.error || "Senha incorreta");
      }
      localStorage.setItem("base44_access_token", data.token);
      if (data.refresh_token) localStorage.setItem("base44_refresh_token", data.refresh_token);
      await playOpeningAudio();
      window.location.href = data.user?.must_change_password
        ? "/users?change_password=1"
        : postLoginDestination();
    } catch (err) {
      setError(err.message || "Erro ao autenticar");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-canvas px-4">
      <audio
        ref={openingAudioRef}
        src="/abertura-app-ia-3s.wav"
        preload="auto"
        aria-hidden="true"
      />
      <div className="w-full max-w-sm">
        <div className="flex flex-col items-center mb-8">
          <img
            src="/logo.jpg"
            alt="Living Finds"
            className="w-44 rounded-2xl shadow-sm mb-4"
          />
          <p className="text-sm text-muted-foreground">Painel Ads · Acesso restrito</p>
        </div>

        <div className="rounded-2xl border border-border bg-card p-6 shadow-sm">
          {error && (
            <div className="mb-4 p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
              {error}
            </div>
          )}
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="email">E-mail</Label>
              <div className="relative">
                <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  id="email"
                  type="email"
                  autoComplete="username"
                  placeholder="seu@email.com.br"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="pl-10 h-12"
                  required
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="password">Senha de acesso</Label>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  id="password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="••••••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="pl-10 h-12"
                  required
                />
              </div>
            </div>
            <Button type="submit" className="w-full h-12 font-medium" disabled={loading}>
              {loading
                ? <><Loader2 className="w-4 h-4 mr-2 animate-spin" />Entrando...</>
                : "Entrar"}
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
