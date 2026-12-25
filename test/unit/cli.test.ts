import { describe, expect, it, vi } from "vitest";
import { main, runtimeUrl } from "../../src/cli/index.js";

const mongo = (url: string) => runtimeUrl("mongodb", url, "byotalk_writer", "new");

describe("the runtime connection string", () => {
  it("signs the MongoDB writer in where it was created, with nothing of the admin's sign-in", () => {
    expect(mongo("mongodb://admin:secret@h1:27017,h2:27017/app?replicaSet=rs0&authSource=admin&authMechanism=SCRAM-SHA-256")).toBe(
      "mongodb://byotalk_writer:new@h1:27017,h2:27017/app?replicaSet=rs0&authSource=app",
    );
    expect(mongo("mongodb+srv://admin:secret@c.example.net/app")).toBe("mongodb+srv://byotalk_writer:new@c.example.net/app?authSource=app");
    expect(mongo("mongodb://localhost/app")).toBe("mongodb://byotalk_writer:new@localhost/app?authSource=app");
  });
  it.each(["mongodb://admin:secret@h:27017", "mongodb://admin:secret@h:27017/", "mongodb://admin:secret@h:27017/?authSource=admin"])("needs a database name: %s", async (url) => {
    expect(() => mongo(url)).toThrow(/must name a database/);
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await main(["db", "migrate", "--url", url])).toBe(1);
      const printed = [...err.mock.calls, ...out.mock.calls].join("");
      expect(printed).toContain("must name a database");
      expect(printed).not.toContain("secret");
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });
  it("replaces credentials in the query of a PostgreSQL URL", () => {
    expect(runtimeUrl("postgres", "postgres://h/app?user=admin&password=secret", "w", "new")).toBe("postgres://w:new@h/app?sslmode=verify-full");
  });
});
