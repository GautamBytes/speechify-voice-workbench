import { SpeechifyWorkbenchStore } from "./db.js";

const command = process.argv[2] || "seed";
const store = new SpeechifyWorkbenchStore();

try {
  if (command === "reset") {
    store.resetDemo();
    console.log(`Reset demo database at ${store.dbPath}`);
  } else if (command === "seed") {
    const pdf = store.getPdfWorkbench();
    console.log(
      `Seeded demo database at ${store.dbPath} (PDF order=${pdf.savedState.orderMode}, anchor=${pdf.savedState.activeBlockId}#${pdf.savedState.activeWordIndex})`
    );
  } else {
    console.error(`Unknown command: ${command}. Use "seed" or "reset".`);
    process.exitCode = 1;
  }
} finally {
  store.close();
}
