import { closeDb, getDb } from "../src/db/client";
import { createUser } from "../src/server/auth";

const username = process.env.QA_USERNAME?.trim().toLowerCase();
const password = process.env.ASCENT_PASSWORD;
if (!username || !/^qa-[a-z0-9][a-z0-9-]{1,61}$/.test(username)) throw new Error("QA_USERNAME must be a dedicated qa-* account.");
if (!password) throw new Error("ASCENT_PASSWORD is required to create the disposable QA account.");

try {
  const id = await createUser(getDb(), { username, name: "CI QA", password });
  console.log(`created disposable QA account ${username} (${id})`);
} finally {
  await closeDb();
}
