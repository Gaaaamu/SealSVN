import { describe, expect, it } from "vitest";
import {
  operationJobHeaderIcon,
  operationJobStatusPresentation,
  operationLabelKey,
} from "../../ui/src/lib/operation-feedback.js";

describe("operation feedback", () => {
  it("shares semantic operation and state keys with job-level status iconography", () => {
    expect(operationLabelKey("property-set")).toBe("job.kind.propertySet");
    expect(operationJobStatusPresentation("update", "running")).toEqual({
      icon: "loading",
      operationKey: "job.kind.update",
      stateKey: "job.state.running",
      tone: "running",
    });
    expect(operationJobStatusPresentation("commit", "succeeded")).toEqual({
      icon: "pass-filled",
      operationKey: "job.kind.commit",
      stateKey: "job.state.succeeded",
      tone: "succeeded",
    });
    expect(operationJobStatusPresentation("merge", "failed")).toEqual({
      icon: "error",
      operationKey: "job.kind.merge",
      stateKey: "job.state.failed",
      tone: "failed",
    });
    expect(operationJobStatusPresentation("cleanup", "cancelled")).toEqual({
      icon: "cancel",
      operationKey: "job.kind.cleanup",
      stateKey: "job.state.cancelled",
      tone: "cancelled",
    });
  });

  it("uses operation-specific header icons while a job is active", () => {
    expect(operationJobHeaderIcon("commit", "running")).toBe("commit-upload");
    expect(operationJobHeaderIcon("update", "cancelling")).toBe("cloud-download");
    expect(operationJobHeaderIcon("automation-script", "queued")).toBe("terminal-powershell");
    expect(operationJobHeaderIcon("commit", "succeeded")).toBe("pass-filled");
    expect(operationJobHeaderIcon("unknown-operation", "running")).toBe("loading");
  });
});
