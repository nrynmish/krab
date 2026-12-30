import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import WebSocket from "ws";
import { sqlite } from "../apps/api/src/storage";
import { coordinator, origin, seed } from "./coordinator";

it("stops at once while a document is open in an editor", async () => {
  const c = await coordinator(sqlite());
  await seed(c, 0);
  await c.app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = c.app.server.address() as AddressInfo;
  const { id, files } = c.project();
  const editor = new WebSocket(
    `ws://127.0.0.1:${port}/api/live?project=${id}&file=${files[0].id}`,
    { headers: { cookie: "krab=owner", origin } },
  );
  const init = await new Promise((resolve, reject) => {
    editor.once("message", (data) => resolve(JSON.parse(String(data)).type));
    editor.once("error", reject);
  });
  expect(init).toBe("init");
  const closed = new Promise((resolve) => editor.once("close", resolve));
  const late = new Promise((resolve) => setTimeout(resolve, 3000, "late"));
  expect(await Promise.race([c.stop(), late])).toBeUndefined();
  await closed;
  // The last thing a stop does is to close the database.
  await expect(c.state.write(() => {})).rejects.toThrow();
});
