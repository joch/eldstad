import { useEffect, useState } from "react";
import type { ProviderJoin, WorkspaceCommunityJoinPage } from "@eldstad/protocol";
import { api } from "./api";
import { Brand } from "./chat";
import { CommunityJoinLinks, useCommunityJoinPage } from "./community-join";
import { SignupChallenge } from "./signup-challenge";

export function ProviderJoinConfirmation({ provider, challengeSiteKey }: {
  provider: ProviderJoin["provider"];
  challengeSiteKey?: string;
}) {
  const [identity, setIdentity] = useState<ProviderJoin>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [challengeToken, setChallengeToken] = useState<string>();
  const { page, loading } = useCommunityJoinPage(undefined, Boolean(identity));

  useEffect(() => {
    const controller = new AbortController();
    api.providerJoin(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.provider === provider) setIdentity(result);
      else setFailed(true);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [provider]);

  async function join() {
    if (!identity || pending || (challengeSiteKey && !challengeToken)) return;
    setPending(true);
    try {
      const { url } = await api.confirmProviderJoin({ confirmationId: identity.confirmationId, challengeToken });
      window.location.replace(url);
    } catch {
      setPending(false);
      setFailed(true);
    }
  }

  return <ProviderJoinCard identity={loading ? undefined : identity} pending={pending} failed={failed} page={page}
    challengeSiteKey={challengeSiteKey} challengeToken={challengeToken} onToken={setChallengeToken} onJoin={join} />;
}

export function ProviderJoinCard({ identity, pending, failed, page, challengeSiteKey, challengeToken, onToken, onJoin }: {
  identity?: ProviderJoin;
  pending: boolean;
  failed: boolean;
  page?: WorkspaceCommunityJoinPage;
  challengeSiteKey?: string;
  challengeToken?: string;
  onToken: (token?: string) => void;
  onJoin: () => void;
}) {
  return <main className="gate">
    <section className="sign-in workspace-onboarding">
      <Brand />
      {failed ? <div className="gate-heading">
        <h1>Couldn’t join workspace</h1>
        <p role="alert">Start again from sign-in or ask a workspace admin for an invitation.</p>
      </div> : !identity ? <p role="status">Checking workspace…</p> : <>
        <div className="gate-heading">
          <h1>Join <bdi>{identity.workspaceName}</bdi>?</h1>
          <p>Joining creates a workspace account for <strong><bdi>{identity.name}</bdi></strong> (<bdi>{identity.email}</bdi>).
            You’ll sign in with <bdi>{identity.providerName}</bdi>.</p>
        </div>
        <CommunityJoinLinks page={page} />
        {challengeSiteKey && <SignupChallenge siteKey={challengeSiteKey} onToken={onToken} />}
        <button type="button" className="primary" disabled={pending || Boolean(challengeSiteKey && !challengeToken)}
          onClick={onJoin}>{pending ? "Joining…" : "Join workspace"}</button>
      </>}
      {!pending && <a className="gate-link" href="/">Back to sign in</a>}
    </section>
  </main>;
}
