#!/usr/bin/env node
import { credentialStore } from "../sn/session.js";

async function main(): Promise<void> {
  const email = process.env.SN_EMAIL ?? process.argv[2];
  if (!email) {
    console.error(
      "Usage: SN_EMAIL=<email> npm run logout   (or: npm run logout -- <email>)",
    );
    process.exit(2);
  }
  const store = await credentialStore();
  const removed = await store.delete(email);
  if (removed) {
    console.error(`Removed stored session for ${email} from ${store.description}.`);
  } else {
    console.error(`No stored session found for ${email} in ${store.description}.`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
