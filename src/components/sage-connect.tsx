import { useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  beginSageOauth,
  connectSage,
  disconnectSage,
  getSageConfig,
  getSageStatus,
  lookupSageCompanies,
  triggerSageSync,
  type SageStatus,
} from "@/lib/sage.functions";
import { Unlink, CheckCircle2, AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { BrandConnectButton } from "@/components/brand-connect-button";
import {
  SAGE_NO_COMPANIES_MESSAGE,
  SAGE_SIGN_IN_NEEDED,
  initialSageCompanyId,
  sageSyncPopulatedFields,
  type SageCompanyProof,
} from "@/lib/sage";
import { SAGE_NOT_SYNCED_HINT } from "@/lib/connect-books-copy";
import { useConnectionProbe } from "@/lib/use-connection-probe";

function SageOauthConnectButton({
  oauth,
  busy,
  onClick,
}: {
  oauth: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  if (!oauth) return null;
  return (
    <button
      type="button"
      data-sage-oauth="connect"
      className="inline-flex min-h-11 items-center justify-center rounded-full bg-[#0B5FFF] px-4 text-sm font-semibold text-white hover:bg-[#2563EB] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0B5FFF] disabled:cursor-not-allowed disabled:opacity-60"
      disabled={busy}
      onClick={onClick}
    >
      {busy ? "Opening Sage…" : "Connect with Sage"}
    </button>
  );
}

type Props = {
  clientId: string | null;
  /** Bump to reload status after a connect from another card. */
  refreshToken?: number;
  /**
   * Eng1: call this only when Sync returns real statement fields.
   * The stub never calls it, so Health and ratios stay unchanged.
   */
  onSyncComplete?: (inputs: Record<string, string>) => void;
  /** Other cards on the page reload after connect or disconnect. */
  onConnectionChange?: () => void;
  /** Show the branded Connect to Sage button first, like Xero and QuickBooks. The form opens on click. */
  buttonFirst?: boolean;
};

export function SageConnectCard({
  clientId,
  refreshToken = 0,
  onSyncComplete,
  onConnectionChange,
  buttonFirst = false,
}: Props) {
  const fetchStatus = useServerFn(getSageStatus);
  const checkConfig = useServerFn(getSageConfig);
  const doLookup = useServerFn(lookupSageCompanies);
  const doConnect = useServerFn(connectSage);
  const doDisconnect = useServerFn(disconnectSage);
  const doSync = useServerFn(triggerSageSync);
  const startOauth = useServerFn(beginSageOauth);
  const [oauth, setOauth] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);

  const { gate, configured, status, reload, clear } = useConnectionProbe<SageStatus>({
    clientId,
    refreshToken,
    id: "sage",
    comingSoon: true,
    probe: async () => {
      const [cfg, next] = await Promise.all([
        checkConfig({ data: undefined as never }),
        fetchStatus({ data: { clientId: clientId! } }),
      ]);
      setOauth(cfg.oauth === true);
      return { configured: cfg.configured, status: next };
    },
  });
  const [connecting, setConnecting] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [emptySyncMessage, setEmptySyncMessage] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [companies, setCompanies] = useState<SageCompanyProof[] | null>(null);
  const [companyId, setCompanyId] = useState("");
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(!buttonFirst);

  const clearCompanyChoice = () => {
    setCompanies(null);
    setCompanyId("");
    setLookupError(null);
  };

  const handleLookup = async () => {
    if (!clientId) return;
    setLookingUp(true);
    setLookupError(null);
    try {
      const result = await doLookup({
        data: {
          clientId,
          username: username.trim(),
          password,
        },
      });
      const next = result.companies;
      setCompanies(next);
      setCompanyId(initialSageCompanyId(next));
      if (next.length === 0) setLookupError(SAGE_NO_COMPANIES_MESSAGE);
    } catch (err) {
      setCompanies(null);
      setCompanyId("");
      setLookupError(err instanceof Error ? err.message : "Could not reach Sage");
    } finally {
      setLookingUp(false);
    }
  };

  const handleConnect = async () => {
    if (!clientId || !companyId.trim()) return;
    setConnecting(true);
    try {
      await doConnect({
        data: {
          clientId,
          username: username.trim(),
          password,
          companyId: companyId.trim(),
        },
      });
      setPassword("");
      setEmptySyncMessage(null);
      toast.success("Sage connected. Sync will not change figures until a statement is available.");
      onConnectionChange?.();
      await reload();
      clearCompanyChoice();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not connect Sage");
    } finally {
      setConnecting(false);
    }
  };

  const handleSync = async () => {
    if (!clientId) return;
    setSyncing(true);
    try {
      const result = await doSync({ data: { clientId } });
      const fields = sageSyncPopulatedFields(result);
      if (fields) {
        setEmptySyncMessage(null);
        onSyncComplete?.(fields);
        toast.success("Sage sync complete — figures updated");
      } else {
        const message =
          "message" in result && typeof result.message === "string" && result.message.trim()
            ? result.message
            : "Sage is connected, but no statement has been synced. Overview figures were left unchanged.";
        setEmptySyncMessage(message);
        toast.message(message);
      }
      await reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sync failed");
      await reload();
    } finally {
      setSyncing(false);
    }
  };

  const handleSageOauth = async () => {
    if (!clientId || oauthBusy) return;
    setOauthBusy(true);
    try {
      const here =
        typeof window === "undefined" ? "" : `${window.location.pathname}${window.location.search}`;
      const { authUrl } = await startOauth({ data: { clientId, returnPath: here } });
      if (!authUrl.startsWith("https://id.sage.com/authorize?")) {
        throw new Error(SAGE_SIGN_IN_NEEDED);
      }
      window.location.assign(authUrl);
    } catch (err) {
      setOauthBusy(false);
      toast.error(err instanceof Error ? err.message : SAGE_SIGN_IN_NEEDED);
    }
  };

  const handleDisconnect = async () => {
    if (!clientId || !confirm("Disconnect Sage? Figures already on the board stay.")) return;
    setDisconnecting(true);
    try {
      await doDisconnect({ data: { clientId } });
      clear();
      setEmptySyncMessage(null);
      onConnectionChange?.();
      toast.success("Sage disconnected");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Disconnect failed");
    } finally {
      setDisconnecting(false);
    }
  };

  if (!clientId) return null;

  if (gate === "checking") {
    return (
      <div className="ledger-connect ledger-connect--panel ledger-connect--row" data-connection-state="checking">
        <Loader2 className="h-4 w-4 animate-spin text-slate-500" />
        <span className="ledger-connect__hint">Checking Sage…</span>
      </div>
    );
  }

  if ((gate === "coming_soon" || configured === false) && !oauth) {
    return (
      <div className="ledger-connect ledger-connect--dashed" data-sage-connect="soon" data-connection-state="coming_soon">
        <p className="ledger-connect__kicker">Sage · Coming soon</p>
        <p className="ledger-connect__body">Sage is not available yet.</p>
      </div>
    );
  }

  if (status) {
    const isError = status.syncStatus === "error";
    return (
      <div className={`ledger-connect ${isError ? "ledger-connect--error" : "ledger-connect--sage"}`}>
        <div className="ledger-connect__head">
          <div className="ledger-connect__identity">
            <div className="ledger-connect__title-row">
              <p className="ledger-connect__kicker" style={{ marginBottom: 0 }}>
                Sage Accounting
              </p>
              {isError ? (
                <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              )}
            </div>
            <p className="ledger-connect__name">
              {status.companyName ?? `Company ${status.companyId}`}
            </p>
            <p className="ledger-connect__meta ledger-connect__meta--flush" data-sage-signin={status.syncError === SAGE_SIGN_IN_NEEDED ? "" : undefined}>
              {status.syncError === SAGE_SIGN_IN_NEEDED
                ? SAGE_SIGN_IN_NEEDED
                : isError
                  ? `Error: ${status.syncError?.slice(0, 80) ?? "unknown"}`
                  : status.syncError?.trim() || "Connected. No Sage statement yet."}
            </p>
            <p id="sage-empty-sync" className="ledger-connect__meta">
              {emptySyncMessage ??
                "Sync does not fill Health or ratios until a Sage statement is available."}
            </p>
          </div>
          <div className="ledger-connect__actions">
            <button
              type="button"
              onClick={handleSync}
              disabled={syncing || disconnecting}
              title="Sync now"
              className="ledger-connect__sync"
            >
              {syncing ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              {syncing ? "Syncing…" : "Sync"}
            </button>
            <button
              type="button"
              onClick={handleDisconnect}
              disabled={syncing || disconnecting}
              title="Disconnect Sage"
              className="ledger-connect__disconnect"
            >
              <Unlink className="h-3 w-3" />
              {disconnecting ? "…" : "Disconnect"}
            </button>
          </div>
        </div>
        {oauth ? (
          <div style={{ marginTop: 12 }}>
            <SageOauthConnectButton oauth={oauth} busy={oauthBusy} onClick={() => void handleSageOauth()} />
          </div>
        ) : null}
      </div>
    );
  }

  if (!showForm) {
    return (
      <div className="ledger-connect ledger-connect--panel" data-sage-connect="start">
        <p className="ledger-connect__kicker">Sage Accounting</p>
        <p className="ledger-connect__hint">{SAGE_NOT_SYNCED_HINT}</p>
        <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 8 }}>
          <SageOauthConnectButton oauth={oauth} busy={oauthBusy} onClick={() => void handleSageOauth()} />
          <BrandConnectButton brand="sage" onClick={() => setShowForm(true)} />
        </div>
      </div>
    );
  }

  const chooseCompany = Boolean(companies && companies.length > 0);

  return (
    <form
      className="ledger-connect ledger-connect--panel"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        if (chooseCompany) {
          void handleConnect();
          return;
        }
        void handleLookup();
      }}
      data-sage-connect="form"
    >
      <p className="ledger-connect__kicker">Sage Accounting</p>
      <p className="ledger-connect__hint">
        South African Sage Business Cloud Accounting. Enter the Sage email and password. Milōn
        asks Sage which companies this login can see, then you choose one.
      </p>
      <div className="ledger-connect__fields">
        <label className="ledger-connect__label">
          Email
          <input
            className="ledger-connect__input"
            type="email"
            name="sage-email"
            autoComplete="username"
            required
            value={username}
            onChange={(event) => {
              setUsername(event.target.value);
              clearCompanyChoice();
            }}
          />
        </label>
        <label className="ledger-connect__label">
          Password
          <input
            className="ledger-connect__input"
            type="password"
            name="sage-password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => {
              setPassword(event.target.value);
              clearCompanyChoice();
            }}
          />
        </label>
        {chooseCompany ? (
          <label className="ledger-connect__label">
            Company
            <select
              className="ledger-connect__input"
              name="sage-company"
              required
              value={companyId}
              onChange={(event) => setCompanyId(event.target.value)}
            >
              {companies && companies.length > 1 ? (
                <option value="">Select a company</option>
              ) : null}
              {companies?.map((company) => (
                <option key={company.companyId} value={company.companyId}>
                  {company.companyName?.trim()
                    ? `${company.companyName.trim()} (${company.companyId})`
                    : `Company ${company.companyId}`}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      {lookupError ? (
        <p className="ledger-connect__hint text-rose-400" role="alert" data-sage-lookup-error="">
          {lookupError}
        </p>
      ) : null}
      <div style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 8 }}>
        <SageOauthConnectButton oauth={oauth} busy={oauthBusy} onClick={() => void handleSageOauth()} />
        {chooseCompany ? (
          <BrandConnectButton
            brand="sage"
            type="submit"
            busy={connecting}
            busyLabel="Checking Sage…"
            disabled={lookingUp || !companyId}
          />
        ) : (
          <button
            type="submit"
            className="brand-connect brand-connect--sage"
            disabled={lookingUp || connecting}
          >
            <span className="brand-connect__label">
              {lookingUp ? "Checking Sage…" : "Find companies"}
            </span>
          </button>
        )}
      </div>
    </form>
  );
}
