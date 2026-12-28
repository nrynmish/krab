import { backup, restore } from "../apps/api/src/backup";
import { storage } from "../apps/api/src/config";
const [op, folder] = process.argv.slice(2);
if (!folder || !["backup", "restore"].includes(op))
  throw Error("Choose backup or restore and a directory");
const { db, objects } = await storage();
try {
  await (op === "backup" ? backup : restore)(db, objects, folder);
  console.log(
    "Completed " + op + " for " + db.read().projects.length + " project(s)",
  );
} finally {
  await db.close();
}
