import { createApp } from "./app.js";
import { SpeechifyWorkbenchStore } from "./db.js";

const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 4410);

const store = new SpeechifyWorkbenchStore();
const app = createApp(store);

const server = app.listen(port, host, () => {
  console.log(
    `Speechify Voice Workbench (local prototype) listening on http://${host}:${port} (db: ${store.dbPath})`
  );
});

const shutdown = () => {
  server.close(() => {
    store.close();
    process.exit(0);
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
