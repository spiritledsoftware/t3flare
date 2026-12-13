// @effect-diagnostics nodeBuiltinImport:off
// SPI-1061 (ADR-0029): the Outbound link is t3's own. Through our one Layer, t3's real `PeerLinks` links, lists,
// resolves and unlinks as stock t3 does (Pre-B's refusals are gone); every error it answers carries no `cause`, which
// can hold the request with a pairing code or the bearer (review M6, plan §5.4). `t3_environment_links`' `notListed` is
// t3's own again, and names a tool the agent is offered.
import * as NodeFs from "node:fs";

import { NodeHttpServer } from "@effect/platform-node";
import { EnvironmentId, PeerLinkError, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PeerLinks from "t3/src/peer/PeerLinks.ts";
import type * as T3PeerNameLookup from "t3/src/peer/PeerNameLookup.ts";
import { descriptorOf, layerLinkingEnvironment, servePeer } from "t3/src/peer/PeerLinks.testkit.ts";
import { expect, it } from "vitest";

import { isDeniedT3Tool } from "../../agents/src/extensions/t3-guidance.ts";
import * as PeerNameLookupShadow from "../src/shadows/peerNameLookup.ts";
import { layerPeerLinksWithoutCause } from "../src/t3/peerLinks.ts";

const cloud: ExecutionEnvironmentDescriptor = descriptorOf("environment-cloud", "Cloud");
const laptop: ExecutionEnvironmentDescriptor = descriptorOf("environment-laptop", "Laptop");

it("links, lists, resolves and unlinks as stock t3 does, through our Layer", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const peer = yield* servePeer(laptop, Layer.empty);
        const context = yield* Layer.build(
          layerPeerLinksWithoutCause.pipe(Layer.provideMerge(layerLinkingEnvironment(cloud))),
        );
        const links = Context.get(context, PeerLinks.PeerLinks);
        const pairing = yield* peer.auth.issuePairingCredential();
        const linked = yield* links.link({
          url: peer.url,
          pairingCode: pairing.credential,
          access: "approval-required",
        });
        const listed = yield* links.list;
        const resolved = yield* links.resolve(laptop.environmentId);
        const removed = yield* links.unlink(laptop.environmentId);
        const after = yield* links.get(laptop.environmentId);
        return { linked, listed, resolved, removed, after, sessions: yield* peer.linkedSessions };
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
  expect(result.linked).toMatchObject({
    environmentId: laptop.environmentId,
    label: "Laptop",
    access: "approval-required",
  });
  expect(result.listed.map((link) => [link.environmentId, link.status])).toEqual([[laptop.environmentId, "reachable"]]);
  expect(result.resolved.token.length).toBeGreaterThan(20);
  expect(result.removed).toEqual({ removed: true, endedThere: true });
  expect(Option.isNone(result.after)).toBe(true);
  // Since v0.1.13 t3's unlink also ends the link's session on the peer.
  expect(result.sessions.length).toBe(0);
});

it("answers every error with t3's reason, message and answeredAs, and no cause", async () => {
  const leaky = new PeerLinkError({
    reason: "unreachable",
    message: "t3's own words",
    answeredAs: "Other",
    cause: new Error("POST https://laptop/oauth/mcp/token Bearer secret-bearer code=PAIRCODE"),
  });
  const fail = () => Effect.fail(leaky);
  const real = PeerLinks.PeerLinks.of({
    link: fail,
    linkUnlessLinked: fail,
    list: fail(),
    names: fail(),
    get: fail,
    unlink: fail,
    resolve: fail,
    // @effect-diagnostics-next-line effectFnOpportunity:off -- a fake service's stub method: Effect.fn's span adds nothing to a stand-in
    recordOutcome: () => Effect.void,
    // @effect-diagnostics-next-line effectFnOpportunity:off -- a fake service's stub method: Effect.fn's span adds nothing to a stand-in
    recordExpiry: () => Effect.void,
  });
  const errors = await Effect.runPromise(
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const id = EnvironmentId.make("environment-laptop");
      return yield* Effect.all([
        Effect.flip(links.link({ url: "https://laptop.example", pairingCode: "PAIRCODE", access: "auto" })),
        Effect.flip(links.linkUnlessLinked({ url: "https://laptop.example", pairingCode: "PAIRCODE", access: "auto" })),
        Effect.flip(links.list),
        Effect.flip(links.names),
        Effect.flip(links.get(id)),
        Effect.flip(links.unlink(id)),
        Effect.flip(links.resolve(id)),
      ]);
    }).pipe(Effect.provide(layerPeerLinksWithoutCause.pipe(Layer.provide(Layer.succeed(PeerLinks.PeerLinks, real))))),
  );
  expect(errors).toHaveLength(7);
  for (const error of errors) {
    expect(error).toMatchObject({
      _tag: "PeerLinkError",
      reason: "unreachable",
      message: "t3's own words",
      answeredAs: "Other",
    });
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toMatch(/secret-bearer|PAIRCODE/);
  }
});

it("leaves t3's `notListed` as t3 wrote it, pointing at a tool the agent is offered (C3)", () => {
  const source = NodeFs.readFileSync(
    new URL("../../../t3code/apps/server/src/peer/PeerForwarding.ts", import.meta.url),
    "utf8",
  );
  const t3Line = /const NOT_LISTED =\s*"([^"]+)"/.exec(source)?.[1];
  expect(t3Line, "t3's NOT_LISTED moved; re-read PeerForwarding.links (U45)").toBeDefined();
  const named = [...t3Line!.matchAll(/\bt3_[a-z_]+/g)].map((match) => match[0]);
  expect(named).toContain("t3_environment_link");
  expect(named.filter(isDeniedT3Tool)).toEqual([]);
});

it("PeerNameLookup shadow matches upstream export surface and delegates to globalThis.fetch", async () => {
  const shadow = PeerNameLookupShadow satisfies typeof T3PeerNameLookup;
  const worker = shadow.makeWorkerResolver({
    executable: "/bundle/t3",
    isExecutable: false,
    environment: {},
    platform: "linux",
  });
  const names = shadow.make(worker, () => 0);
  const peerFetch = shadow.makeFetch(names.lookup);
  expect(typeof peerFetch.fetch).toBe("function");
  await expect(peerFetch.close()).resolves.toBeUndefined();
  worker.close();
});
