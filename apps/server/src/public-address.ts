import { lookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";

const globalIPv6 = ipaddr.IPv6.parse("2000::");

export function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const parsed = ipaddr.process(address);
  return parsed.range() === "unicast" && (!(parsed instanceof ipaddr.IPv6) || parsed.match(globalIPv6, 3));
}

export function publicAddressLookup(errorMessage: string): LookupFunction {
  return (hostname, options, callback) => {
    void lookup(hostname, { ...options, all: true }).then((addresses) => {
      const first = addresses[0];
      if (!first || addresses.some(({ address }) => !isPublicAddress(address))) {
        callback(new Error(errorMessage), "");
        return;
      }
      // Give the connector the same addresses we checked, so it never resolves the hostname again.
      if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    }, (error: NodeJS.ErrnoException) => callback(error, ""));
  };
}
