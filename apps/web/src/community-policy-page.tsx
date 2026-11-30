import { useEffect, useState } from "react";
import type { CommunityPolicyKind, WorkspaceCommunityPolicyPage } from "@eldstad/protocol";
import { api, ApiError } from "./api";
import { Brand } from "./chat";
import { communityPolicyLabels } from "./community-join";

type PolicyResult = { status: "loading" | "unavailable" | "error" }
  | { status: "ready"; page: WorkspaceCommunityPolicyPage };

export function CommunityPolicyPage({ kind }: { kind: CommunityPolicyKind }) {
  const label = communityPolicyLabels[kind];
  const [result, setResult] = useState<PolicyResult>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const workspaceName = result.status === "ready" ? result.page.name : undefined;

  useEffect(() => {
    document.title = `${label} · ${workspaceName ?? "Eldstad"}`;
  }, [label, workspaceName]);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    void api.communityPolicy(kind, signal).then((page) => {
      if (!controller.signal.aborted) setResult({ status: "ready", page });
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) {
        setResult({ status: failure instanceof ApiError && failure.status === 404 ? "unavailable" : "error" });
      }
    });
    return () => controller.abort();
  }, [attempt, kind]);

  return <main className="gate community-policy-gate">
    <article className="sign-in community-policy-page" aria-labelledby="community-policy-title">
      <Brand />
      <header className="gate-heading">
        <h1 id="community-policy-title">{label}</h1>
        {workspaceName && <p>{workspaceName}</p>}
      </header>
      {result.status === "loading" && <p role="status">Loading policy…</p>}
      {result.status === "unavailable" && <p>This page is unavailable.</p>}
      {result.status === "error" && <div className="gate-heading">
        <p role="alert">Could not load this page.</p>
        <button type="button" className="secondary community-policy-retry" onClick={() => {
          setResult({ status: "loading" });
          setAttempt((previous) => previous + 1);
        }}>Try again</button>
      </div>}
      {result.status === "ready" && <div className="community-policy-text">
        {result.page.text.split(/\r?\n(?:[ \t]*\r?\n)+/).map((paragraph, index) => <p key={index}>{paragraph}</p>)}
      </div>}
      <a className="gate-link" href="/">Back to Eldstad</a>
    </article>
  </main>;
}
