// One Packdeck process that needs the Grok sign-in fresh: the concurrent-refresh check starts several at once.
import { openAccounts } from "../src/accounts.ts";
import { freshAccount } from "../src/sign-in.ts";

const [accountsHome, library, endpoints] = process.argv.slice(2);
const account = await freshAccount(openAccounts(accountsHome, library), "grok", { endpoints: JSON.parse(endpoints) });
process.stdout.write(JSON.stringify({ access: account.access, refresh: account.refresh }));
