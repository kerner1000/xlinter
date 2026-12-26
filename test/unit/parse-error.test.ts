import { expect, it } from "vitest";
import { describeReadError } from "../../src/rule/parse-error.js";

it.each([undefined, -123456789])("keeps the original message when errno %s has no description", (errno) => {
  const error = Object.assign(new Error("read failed"), { code: "EIO", errno });
  expect(describeReadError(error)).toBe("read failed");
});
