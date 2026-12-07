// SPI-1172: upstream contract pin between modelFailureDetail and pi-ai's retry regexes, plus pushed state redaction.
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { type ModelFailureCode, modelFailureDetail } from "@t3flare/models/failures";
import { describe, expect, it } from "vitest";

import { FAULT_ECHOED_SECRETS } from "../src/session/modelLimits.ts";
import { liveOf, pushedEntry, turnDetail } from "../src/session/state.ts";

describe("endpoint failure invariants", () => {
  it("every stop code produces text pi-ai will not retry; every retryable code produces text pi-ai retries", () => {
    const stopped: ReadonlyArray<ModelFailureCode> = [
      "usage_limit",
      "workspace_limit",
      "spend_limit",
      "rate_limited",
      "key_refused",
      "sign_in_refused",
      "credential_needed",
      "plan_not_eligible",
      "unsupported_request",
    ];
    for (const code of stopped) {
      const errorMessage = modelFailureDetail({ class: "usage_limit", code, retryable: false, stop: true });
      expect(isRetryableAssistantError({ stopReason: "error", errorMessage } as never), code).toBe(false);
    }
    for (const code of ["rate_limited", "overloaded", "server_error", "unavailable"] as const) {
      const errorMessage = modelFailureDetail({ class: "provider_error", code, retryable: true, stop: false });
      expect(isRetryableAssistantError({ stopReason: "error", errorMessage } as never), code).toBe(true);
    }
  });

  it("redacts echoed credentials from pushed assistant entries, run failures, and turn details", () => {
    const echoed = `401 invalid x-api-key: ${FAULT_ECHOED_SECRETS[0]}; Bearer ${FAULT_ECHOED_SECRETS[1]}; ${FAULT_ECHOED_SECRETS[2]}`;
    const entry = pushedEntry(
      {
        id: 1,
        kind: "message",
        model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: echoed }],
      },
      "t",
    );
    const live = liveOf(
      { run: { taskId: "1" }, runFailure: { reason: "model_error", detail: echoed, taskId: "1" } },
      () => "t",
    );
    const pushed = JSON.stringify([entry, live]);
    for (const secret of FAULT_ECHOED_SECRETS) expect(pushed).not.toContain(secret);
    expect(pushed).toContain("[redacted]");
    expect(turnDetail(`run failed: ${FAULT_ECHOED_SECRETS[2]}`)).not.toContain(FAULT_ECHOED_SECRETS[2]);
  });
});
