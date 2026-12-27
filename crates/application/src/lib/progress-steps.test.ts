import { describe, expect, it } from "vitest";
import type { DaemonBootstrapStatus } from "@/api";
import {
  bootstrapSteps,
  nextBootstrapFlow,
  updateSteps,
  type BootstrapFlow,
} from "./progress-steps";

/** Feed statuses through the flow tracker the way the dialog does. */
function run(statuses: DaemonBootstrapStatus[]) {
  let flow: BootstrapFlow = null;
  return statuses.map((status) => {
    flow = nextBootstrapFlow(flow, status);
    return bootstrapSteps(flow, status);
  });
}

describe("bootstrapSteps", () => {
  it("shows no steps for a plain start of an installed service", () => {
    expect(run([{ status: "checking" }, { status: "starting" }])).toEqual([
      null,
      null,
    ]);
  });

  it("walks an installation through verify, install and start", () => {
    const steps = run([
      { status: "verifying" },
      { status: "installing" },
      { status: "starting" },
    ]);
    expect(steps.map((step) => step?.current)).toEqual([0, 1, 2]);
    expect(steps[2]?.steps).toEqual(["Verify", "Install", "Start"]);
  });

  it("adds a download step and fills it by bytes once they arrive", () => {
    const steps = run([
      { status: "downloading", received: 0, total: 100 },
      { status: "downloading", received: 25, total: 100 },
      { status: "verifying" },
      { status: "starting" },
    ]);
    expect(steps[0]).toMatchObject({ current: 0, fraction: undefined });
    expect(steps[1]).toMatchObject({ current: 0, fraction: 0.25 });
    expect(steps[3]).toMatchObject({
      steps: ["Download", "Verify", "Install", "Start"],
      current: 3,
    });
  });

  it("forgets the installation after a failure", () => {
    const steps = run([
      { status: "installing" },
      { status: "failed", error: "no" },
      { status: "checking" },
      { status: "starting" },
    ]);
    expect(steps).toEqual([expect.anything(), null, null, null]);
  });
});

describe("updateSteps", () => {
  it("fills the application download by bytes", () => {
    expect(
      updateSteps({
        component: "application",
        status: { status: "downloading", received: 50, total: 200 },
      }),
    ).toMatchObject({ current: 0, fraction: 0.25 });
  });

  it("pulses the daemon download, which reports no bytes", () => {
    expect(
      updateSteps({
        component: "daemon",
        status: { status: "downloading", received: 0, total: 3000 },
      }),
    ).toMatchObject({ current: 0, fraction: undefined });
  });

  it("marks a rollback as a failed restart", () => {
    expect(
      updateSteps({ component: "daemon", status: { status: "rollingBack" } }),
    ).toMatchObject({ current: 3, failed: true });
  });

  it("shows nothing once complete or failed", () => {
    expect(updateSteps({ component: "complete" })).toBeNull();
    expect(
      updateSteps({
        component: "application",
        status: { status: "failed", error: "no" },
      }),
    ).toBeNull();
  });
});
