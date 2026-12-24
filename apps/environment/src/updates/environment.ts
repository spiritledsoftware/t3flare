// @effect-diagnostics globalFetch:off globalDate:off cryptoRandomUUID:off
// The Environment DO's in-app Updates (ADR-0037): the records in its storage, and GitHub Actions on the update target's
// repository with a token from the DO's own minter (`UPDATE_DISPATCH_GITHUB_PERMISSIONS`, plan D5), minted per request
// and dropped. Without an update target (`T3FLARE_UPDATE_REPO` unset, plan D14; docs/deploy.md) nothing is dispatched.
import { UPDATE_DISPATCH_GITHUB_PERMISSIONS } from "@t3flare/github-app/permissions";

import type { GitHubTokens } from "../agents/github.ts";
import { type ActionsClient, actionsClient, updateRepoOf } from "./actions.ts";
import { updates, type Updates, type UpdateStore } from "./records.ts";

/**
 * GitHub Actions client for `T3FLARE_UPDATE_REPO` using `UPDATE_DISPATCH_GITHUB_PERMISSIONS` (ADR-0037 / ADR-0053),
 * minted per request and dropped. Returns `undefined` when no valid update target is configured.
 */
export const updateActionsClient = (input: {
  readonly target: string | undefined;
  readonly github: () => GitHubTokens;
  /** Each GitHub request's bound (`OUTSIDE_REQUEST_MS`). */
  readonly timeoutMs?: () => number;
}): ActionsClient | undefined => {
  const repo = updateRepoOf(input.target);
  return repo === undefined
    ? undefined
    : actionsClient({
        repo,
        token: async () =>
          (
            await input.github().mint({
              owner: repo.owner.toLowerCase(),
              repositories: [repo.name],
              permissions: UPDATE_DISPATCH_GITHUB_PERMISSIONS,
            })
          ).token,
        fetch: (url, init) => fetch(url, init),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      });
};

export const environmentUpdates = (input: {
  readonly target: string | undefined;
  readonly store: UpdateStore;
  readonly github: () => GitHubTokens;
  /** Each GitHub request's bound (`OUTSIDE_REQUEST_MS`). */
  readonly timeoutMs?: () => number;
}): Updates =>
  updates({
    store: input.store,
    actions: updateActionsClient(input),
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
  });
