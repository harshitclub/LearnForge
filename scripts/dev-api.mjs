import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { pathToFileURL } from "node:url";

// A crashed API must not leave a healthy-looking watcher with no listener.
// Fail visibly after repeated startup failures (bad config, port in use, etc.).
export function superviseApi({
  watchFiles = true,
  stdio = "inherit",
  onStart = () => {},
} = {}) {
  let active,
    timer,
    debounce,
    watcher,
    stopped = false,
    reloading = false,
    failures = 0;
  function launch() {
    if (stopped) return;
    reloading = false;
    const started = Date.now();
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/server.ts"],
      { stdio, windowsHide: true },
    );
    active = child;
    child.on("error", (err) => console.error("API process error", err.message));
    child.once("close", (code, signal) => {
      active = undefined;
      if (stopped) return;
      if (reloading) {
        launch();
        return;
      }
      if (Date.now() - started > 60000) failures = 0;
      failures++;
      console.error(new Date().toISOString(), "API exited", code, signal);
      if (failures > 3) {
        console.error(
          "API restart limit reached. Check the preceding errors and restart npm run dev.",
        );
        watcher?.close();
        clearTimeout(debounce);
        process.exitCode = 1;
        return;
      }
      timer = setTimeout(launch, 500 * 2 ** (failures - 1));
    });
    onStart(child);
  }
  if (watchFiles)
    watcher = watch("src", { recursive: true }, (_, file) => {
      if (!file?.endsWith(".ts")) return;
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        failures = 0;
        clearTimeout(timer);
        if (active) {
          reloading = true;
          active.kill();
        } else launch();
      }, 300);
    });
  launch();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(debounce);
    watcher?.close();
    active?.kill();
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const stop = superviseApi();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
