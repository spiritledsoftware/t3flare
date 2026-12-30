// @effect-diagnostics globalConsole:off nodeBuiltinImport:off
// Step 3, M5: a one-time pairing code from the stage (a client pairing, or a link's), written to a 0600 file and not
// printed, for typing into the desktop app.
//
//   node scripts/stage.ts run step3 mint-code <file>
import * as fs from "node:fs";

import { base, mintAdminPairingToken } from "./lib/client.ts";

const file = process.argv[2] ?? "";
const { credential } = await mintAdminPairingToken({ label: "desktop demo" });
fs.writeFileSync(file, credential, { mode: 0o600 });
console.log(JSON.stringify({ host: base.host, written: file }));
