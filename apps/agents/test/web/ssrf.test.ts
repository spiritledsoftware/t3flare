import { describe, expect, it } from "vitest";
import { blockedAddressReason, blockedHostReason } from "../../src/extensions/web/ssrf.ts";

/** The host of `url` as the fetch guard sees it: after the WHATWG URL parser has normalised it. */
const host = (url: string): string => new URL(url).hostname;

const blockedUrls = [
  // Loopback (distinct normalised hosts).
  "http://127.0.0.1/",
  "http://[::1]/",
  "http://localhost/",
  "http://LOCALHOST./",
  "http://foo.localhost/",
  "http://localhost../",
  // Private and shared ranges.
  "http://10.0.0.1/",
  "http://172.16.0.1/",
  "http://172.31.255.255/",
  "http://192.168.1.1/",
  "http://100.64.0.1/",
  "http://100.127.255.255/",
  "http://0.0.0.0/",
  "http://198.18.0.1/",
  // Link-local, and the cloud metadata services.
  "http://169.254.169.254/",
  "http://[fd00:ec2::254]/",
  "http://[fe80::1]/",
  "http://metadata.google.internal/",
  "http://metadata.google.internal./",
  "http://instance-data.ec2.internal/",
  "http://metadata/",
  "http://100.100.100.200/",
  // Unique-local, multicast, and unspecified IPv6.
  "http://[fc00::1]/",
  "http://[fdff::1]/",
  "http://[ff02::1]/",
  "http://[::]/",
  // IPv4 inside IPv6.
  "http://[::ffff:127.0.0.1]/",
  "http://[::ffff:a9fe:a9fe]/",
  "http://[::ffff:0:7f00:1]/",
  "http://[::ffff:0:a9fe:a9fe]/",
  "http://[::ffff:0:10.0.0.1]/",
  "http://[::127.0.0.1]/",
  "http://[64:ff9b::7f00:1]/",
  "http://[2002:7f00:1::]/",
  // Names that are not public hostnames.
  "http://intranet/",
  "http://printer.local/",
  "http://nas.home.arpa/",
  // Reserved and multicast IPv4.
  "http://224.0.0.1/",
  "http://255.255.255.255/",
  "http://192.0.2.1/",
];

const allowedUrls = [
  "https://example.com/",
  "https://example.com./",
  "http://93.184.216.34/",
  "http://172.15.0.1/",
  "http://172.32.0.1/",
  "http://100.63.255.255/",
  "http://100.128.0.1/",
  "http://[2606:4700:4700::1111]/",
  "http://[::ffff:8.8.8.8]/",
  "http://[::ffff:0:808:808]/",
];

describe("blockedHostReason", () => {
  it("refuses loopback, private, link-local, metadata, IPv4-in-IPv6, non-public, and reserved URLs", () => {
    for (const url of blockedUrls) {
      expect(blockedHostReason(host(url)), url).toEqual(expect.any(String));
    }
  });

  it("allows public domains, public IPs, and CIDR boundary neighbours", () => {
    for (const url of allowedUrls) {
      expect(blockedHostReason(host(url)), url).toBeUndefined();
    }
  });

  it("decodes numeric and trailing-dot hostnames as a resolver would", () => {
    for (const name of ["2130706433", "0x7f.1", "0177.0.0.01", "127.0.0.1.", "0300.0250.0.1"]) {
      expect(blockedHostReason(name), name).toEqual(expect.any(String));
    }
    // inet_aton reads 8.8.2056 as 8.8.8.8.
    expect(blockedHostReason("8.8.2056")).toBeUndefined();
  });

  it("refuses an IPv6 zone identifier and an empty host", () => {
    expect(blockedHostReason("[fe80::1%25eth0]")).toEqual(expect.any(String));
    expect(blockedHostReason("")).toEqual(expect.any(String));
  });
});

describe("blockedAddressReason", () => {
  it("refuses private, loopback, ULA, link-local, and mapped resolved addresses, plus non-IP text", () => {
    for (const address of ["10.1.2.3", "::1", "fd12:3456::1", "169.254.169.254", "::ffff:10.0.0.1", "not-an-ip"]) {
      expect(blockedAddressReason(address), address).toEqual(expect.any(String));
    }
  });

  it("allows public resolved addresses", () => {
    for (const address of ["93.184.216.34", "2606:4700:4700::1111"]) {
      expect(blockedAddressReason(address), address).toBeUndefined();
    }
  });
});
