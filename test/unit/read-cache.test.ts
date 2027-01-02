import { describe, expect, it, vi } from "vitest";
import {
  DOC_BYTES_PER_CHAR, ENTRY_OVERHEAD_BYTES, ReadCache, TEXT_BYTES_PER_CHAR,
} from "../../src/engine/read-cache.js";
import { parseStructured } from "../../src/structured/parse.js";

const docLoader = (file: string, content: string, format: "yaml" | "yaml-multi" = "yaml") =>
  vi.fn(async () => ({ doc: parseStructured(file, content, format), sourceLength: content.length }));

describe("ReadCache", () => {
  it("reuses text and doc reads and keeps formats separate", async () => {
    const cache = new ReadCache();
    const raw = "kind: app\n";
    const [loadText, loadYaml, loadMulti] = [vi.fn(async () => raw), docLoader("a.yaml", raw), docLoader("a.yaml", raw, "yaml-multi")];

    expect(await cache.getText("/repo/a.yaml", loadText)).toBe(raw);
    expect(await cache.getText("/repo/a.yaml", loadText)).toBe(raw);
    const d1 = await cache.getDoc("/repo/a.yaml", "yaml", loadYaml);
    expect(await cache.getDoc("/repo/a.yaml", "yaml", loadYaml)).toBe(d1);
    const m1 = await cache.getDoc("/repo/a.yaml", "yaml-multi", loadMulti);
    expect(await cache.getDoc("/repo/a.yaml", "yaml-multi", loadMulti)).toBe(m1);
    expect(m1).not.toBe(d1);
    expect([loadText.mock.calls.length, loadYaml.mock.calls.length, loadMulti.mock.calls.length]).toEqual([1, 1, 1]);
    expect(cache.size).toBe(3);
    expect(cache.bytes).toBe(3 * ENTRY_OVERHEAD_BYTES + raw.length * (TEXT_BYTES_PER_CHAR + 2 * DOC_BYTES_PER_CHAR));
  });

  it("does not cache failed text or doc loads", async () => {
    const cache = new ReadCache();
    const loadText = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error("read failed")).mockResolvedValueOnce("ok\n");
    const loadDoc = vi.fn<() => Promise<{ doc: ReturnType<typeof parseStructured>; sourceLength: number }>>()
      .mockRejectedValueOnce(new Error("parse failed"))
      .mockResolvedValueOnce({ doc: parseStructured("a.yaml", "a: 1\n", "yaml"), sourceLength: 5 });

    await expect(cache.getText("/repo/a.txt", loadText)).rejects.toThrow("read failed");
    await expect(cache.getDoc("/repo/a.yaml", "yaml", loadDoc)).rejects.toThrow("parse failed");
    expect([cache.size, cache.bytes]).toEqual([0, 0]);
    expect(await cache.getText("/repo/a.txt", loadText)).toBe("ok\n");
    await cache.getDoc("/repo/a.yaml", "yaml", loadDoc);
    expect([loadText.mock.calls.length, loadDoc.mock.calls.length]).toEqual([2, 2]);
  });

  it("bounds memory by maxBytes, skips oversized/excess entries, and frees on deletePath/clear", async () => {
    const small = "a: 1\n";
    const cost = ENTRY_OVERHEAD_BYTES + small.length * DOC_BYTES_PER_CHAR;
    const cache = new ReadCache({ maxBytes: cost * 2 });
    const [loadA, loadB, loadC] = [docLoader("a.yaml", small), docLoader("b.yaml", small), docLoader("c.yaml", small)];
    const loadHuge = docLoader("huge.yaml", `x: ${"a".repeat(200)}\n`);

    await cache.getDoc("/repo/a.yaml", "yaml", loadA);
    await cache.getDoc("/repo/huge.yaml", "yaml", loadHuge);
    await cache.getDoc("/repo/b.yaml", "yaml", loadB);
    await cache.getDoc("/repo/c.yaml", "yaml", loadC);
    expect([cache.size, cache.bytes]).toEqual([2, cost * 2]);

    await cache.getDoc("/repo/a.yaml", "yaml", loadA);
    await cache.getDoc("/repo/b.yaml", "yaml", loadB);
    await cache.getDoc("/repo/c.yaml", "yaml", loadC);
    await cache.getDoc("/repo/huge.yaml", "yaml", loadHuge);
    expect([loadA.mock.calls.length, loadB.mock.calls.length, loadC.mock.calls.length, loadHuge.mock.calls.length]).toEqual([1, 1, 2, 2]);

    cache.deletePath("/repo/a.yaml");
    expect([cache.size, cache.bytes]).toEqual([1, cost]);
    await cache.getDoc("/repo/c.yaml", "yaml", loadC);
    await cache.getDoc("/repo/c.yaml", "yaml", loadC);
    expect(loadC).toHaveBeenCalledTimes(3);

    cache.clear();
    expect([cache.size, cache.bytes]).toEqual([0, 0]);
  });

  it("enforces maxEntries independently of maxBytes", async () => {
    const cache = new ReadCache({ maxBytes: 1024 * 1024, maxEntries: 2 });
    const [l1, l2, l3] = [vi.fn(async () => "1"), vi.fn(async () => "2"), vi.fn(async () => "3")];
    await cache.getText("/repo/1.txt", l1);
    await cache.getText("/repo/2.txt", l2);
    await cache.getText("/repo/3.txt", l3);
    await cache.getText("/repo/3.txt", l3);
    expect([cache.size, l3.mock.calls.length]).toEqual([2, 2]);
  });
});
