import { describe, expect, it } from "vitest";
import {
  classForPersons,
  personsToCountClass,
  personsToClass,
} from "../../../src/core/dataset/class.ts";

describe("dataset class buckets", () => {
  it("maps persons to binary classes", () => {
    expect(personsToClass(0)).toBe("empty");
    expect(personsToClass(1)).toBe("person");
    expect(personsToClass(4)).toBe("person");
  });

  it("maps persons to count classes", () => {
    expect(personsToCountClass(0)).toBe("0");
    expect(personsToCountClass(1)).toBe("1");
    expect(personsToCountClass(2)).toBe("2+");
    expect(personsToCountClass(9)).toBe("2+");
  });

  it("uses the export scheme", () => {
    expect(classForPersons(2, "binary")).toBe("person");
    expect(classForPersons(2, "count")).toBe("2+");
  });
});
