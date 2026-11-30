import { useEffect, useState } from "react";
import { useTr } from "../../state/lang";
import { fetchEngineHttps, secureVersionUrl, type EngineHttps } from "../../lib/secureVersion";
import { Section } from "./SettingsLayout";

/** The engine's HTTPS, as `/api/version` reports it: undefined while asking, null when it is off. */
export function useEngineHttps(): EngineHttps | null | undefined {
  const [https, setHttps] = useState<EngineHttps | null | undefined>(undefined);
  useEffect(() => {
    const ac = new AbortController();
    fetchEngineHttps(ac.signal)
      .then(setHttps)
      .catch(() => {
        if (!ac.signal.aborted) setHttps(null);
      });
    return () => ac.abort();
  }, []);
  return https;
}

/** "Open the secure version": the same page over the engine's HTTPS, for a page that came over
 *  plain http from another device. Nothing when there is no such page to open. */
export function SecureVersionLink({ https }: { https: EngineHttps | null | undefined }) {
  const tr = useTr();
  const url = typeof window === "undefined" ? null : secureVersionUrl(window.location, https ?? null);
  if (!url) return null;
  return (
    <a
      href={url}
      className="inline-flex min-h-9 items-center font-medium text-[var(--color-accent)] underline max-md:min-h-11"
      data-testid="secure-version-link"
    >
      {tr("secure_version_open", undefined, "Open the secure version")}
    </a>
  );
}

/** Settings › Secure connection (the browser web UI only): whether this page is a secure
 *  context, the link to the HTTPS one, and the certificate's fingerprint to check the browser's
 *  warning against. */
export function SecureConnectionSection() {
  const tr = useTr();
  const https = useEngineHttps();
  const secure = typeof window !== "undefined" && window.isSecureContext;
  return (
    <Section title={tr("secure_conn_title", undefined, "Secure connection")} testId="secure-connection">
      <p className="text-xs text-[var(--color-muted)]">
        {secure
          ? tr(
              "secure_conn_is_secure",
              undefined,
              "This page is a secure connection, so controllers, the microphone and video decoding can work in this browser.",
            )
          : tr(
              "secure_conn_not_secure",
              undefined,
              "This page came over plain http from another device. Browsers turn off controllers, the microphone and video decoding on such pages.",
            )}
      </p>
      {!secure && https && (
        <div className="mt-2 space-y-1 text-xs text-[var(--color-muted)]">
          <SecureVersionLink https={https} />
          <p>
            {tr(
              "secure_conn_warning_hint",
              undefined,
              "The first time, your browser warns that the certificate is not trusted, because this engine made it itself. Check that the fingerprint below matches, then continue to the page.",
            )}
          </p>
        </div>
      )}
      {!secure && https === null && (
        <p className="mt-2 text-xs text-[var(--color-muted)]">
          {tr(
            "secure_conn_off",
            undefined,
            "HTTPS is off on this engine. Restart it with PS5UPLOAD_HTTPS=1 to turn it on.",
          )}
        </p>
      )}
      {https && https.sha256 && (
        <div className="mt-3 text-xs">
          <div className="text-[var(--color-muted)]">
            {tr("secure_conn_fingerprint", undefined, "Certificate fingerprint (SHA-256)")}
          </div>
          <code className="mt-1 block break-all font-mono text-[11px]" data-testid="secure-fingerprint">
            {https.sha256}
          </code>
        </div>
      )}
    </Section>
  );
}
