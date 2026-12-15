import { expect, it } from "vitest";
import { shortHostName } from "../views/common";

it("names the core's computer the short way for the account row; the full name stays in its tooltip", () => {
  expect(shortHostName("Alexs-Mac-Mini.local")).toBe("Mac mini");
  expect(shortHostName("Sams-MacBook-Pro.lan")).toBe("MacBook Pro");
  expect(shortHostName("Mac mini")).toBe("Mac mini");
  expect(shortHostName("build-box.example.com")).toBe("build-box");
  expect(shortHostName("WORKPC")).toBe("WORKPC");
  expect(shortHostName("10.0.0.12")).toBe("10.0.0.12");
});
