import { backup, restore } from "../apps/api/src/backup";
import { storage } from "../apps/api/src/config";
const [op, folder] = process.argv.slice(2);
if (!folder || !["backup", "restore"].includes(op))
  throw Error("Choose backup or restore and a directory");
const { db, objects, upkeep } = await storage({
  error: (_details, message) => console.error(message),
});
try {
  // Uploads are refused until the bucket has been listed once.
  // Nothing else of upkeep may run: this is not the deployment.
  if (op === "restore") await upkeep?.prepare();
  await (op === "backup" ? backup : restore)(db, objects, folder);
  console.log(
    "Completed " + op + " for " + db.read().projects.length + " project(s)",
  );
} finally {
  await upkeep?.stop();
  await db.close();
}
