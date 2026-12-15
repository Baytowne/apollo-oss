import { describe, expect, it } from "vitest";
import { needsSignIn } from "../settings";

const offer = { name: "Bay ID" };

describe("the sign-in screen", () => {
  it("is absent when no sign-in is offered, whatever the connection says", () => {
    expect(needsSignIn({ offer: null, connState: "unauthorized", session: { owner: null, pending: false } })).toBe(false);
    expect(needsSignIn({ offer: undefined, connState: "unauthorized", session: null })).toBe(false);
  });

  it("appears at once when a remote core refuses the token", () => {
    expect(needsSignIn({ offer, connState: "unauthorized", session: null })).toBe(true);
  });

  it("holds a desktop release build until its own Bay ID sign-in is done", () => {
    // The bundled core needs no account, so the connection is fine; the sign-in is the access check.
    expect(needsSignIn({ offer, connState: "connected", session: { owner: null, pending: false } })).toBe(true);
    expect(needsSignIn({ offer, connState: "connected", session: { owner: null, pending: true } })).toBe(true);
    expect(needsSignIn({ offer, connState: "connected", session: { owner: "Owner", pending: false } })).toBe(false);
  });

  it("holds a public build's page from the launch marker, before any sign-in answer arrives", () => {
    expect(needsSignIn({ offer: null, connState: "connected", session: null, accountBuild: true })).toBe(true);
    expect(needsSignIn({ offer: null, connState: "connected", session: { owner: null, pending: false }, accountBuild: true })).toBe(true);
    expect(needsSignIn({ offer: null, connState: "connected", session: { owner: "Owner", pending: false }, accountBuild: true })).toBe(false);
  });

  it("does not flash before the session answer arrives", () => {
    expect(needsSignIn({ offer, connState: "connected", session: null })).toBe(false);
  });
});
