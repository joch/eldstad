import { useEffect, useState } from "react";
import { normalizeCommunityLink, type WorkspaceCommunityJoinPage } from "@eldstad/protocol";
import { api } from "./api";
import { SafeLink } from "./safe-link";

export function useCommunityJoinPage(token?: string, active = true) {
  const [result, setResult] = useState<{ token?: string; page?: WorkspaceCommunityJoinPage }>();

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    void api.communityJoinPage(token, signal).then(({ page }) => {
      if (!controller.signal.aborted) setResult({ token, page });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ token });
    });
    return () => controller.abort();
  }, [active, token]);

  return {
    loading: active && (!result || result.token !== token),
    page: active && result?.token === token ? result?.page : undefined,
  };
}

export function CommunityJoinLinks({ page }: { page: WorkspaceCommunityJoinPage | undefined }) {
  if (!page) return null;
  const rules = page.rulesUrl && normalizeCommunityLink(page.rulesUrl);
  const privacy = page.privacyUrl && normalizeCommunityLink(page.privacyUrl);
  const contact = page.abuseContactUrl && normalizeCommunityLink(page.abuseContactUrl, true);
  if (!rules && !privacy && !contact) return null;
  return <ul className="community-join-links" aria-label="Community information">
    {rules && <li><SafeLink href={rules} text="Community rules" /></li>}
    {privacy && <li><SafeLink href={privacy} text="Privacy notice" /></li>}
    {contact && <li>{contact.startsWith("mailto:")
      ? <a href={contact}>Abuse or appeal contact</a>
      : <SafeLink href={contact} text="Abuse or appeal contact" />}</li>}
  </ul>;
}
