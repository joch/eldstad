import { domainToASCII } from "node:url";
import type { WorkspaceSignupMode } from "@eldstad/protocol";

export function normalizeSignupDomain(input: string): string | undefined {
  const value = input.trim();
  if (!/^[\p{L}\p{M}\p{N}.-]+$/u.test(value)) return undefined;
  const domain = domainToASCII(value).toLowerCase();
  const labels = domain.split(".");
  if (domain.length > 253 || labels.length < 2 || /^\d+$/.test(labels.at(-1)!)) return undefined;
  if (!labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return undefined;
  return domain;
}

export function admitsSignupEmail(mode: WorkspaceSignupMode, domains: readonly string[], email: string): boolean {
  if (mode !== "domains") return true;
  const separator = email.lastIndexOf("@");
  const domain = separator > 0 && normalizeSignupDomain(email.slice(separator + 1));
  return Boolean(domain && domains.includes(domain));
}
