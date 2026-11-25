import { AsyncLocalStorage } from "node:async_hooks";

export const signInMethods = ["password", "passkey", "google", "companySso"] as const;
export type SignInMethod = typeof signInMethods[number];
export type SignInMethods = Record<SignInMethod, boolean>;
export type SignInCapabilities = Pick<SignInMethods, "passkey" | "google">;

export const browserSignInMethod = new AsyncLocalStorage<SignInMethod>();

export function signInMethodFlags(methods: readonly SignInMethod[]): SignInMethods {
  return { password: methods.includes("password"), passkey: methods.includes("passkey"),
    google: methods.includes("google"), companySso: methods.includes("companySso") };
}
