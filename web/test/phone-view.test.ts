import { describe, expect, test } from "bun:test";
import { phoneViewFor } from "../src/lib/phone-view";

describe("phoneViewFor", () => {
  test("read-only unless the desktop layout is editor-only", () => {
    expect(phoneViewFor("split")).toBe("preview");
    expect(phoneViewFor("preview")).toBe("preview");
    expect(phoneViewFor("edit")).toBe("edit");
  });
});
