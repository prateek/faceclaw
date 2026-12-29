import { launchWorkerAppWindow, type AppDefinition } from "../app-definition";
import { followPhoneTasks } from "./phone-companion";

/** The one place the worker is constructed (string-literal path for the webpack worker loader). */
const createWorker = () => new Worker("./orca-app.worker");

const orcaApp: AppDefinition = {
  appId: "orca",
  title: "Orca",
  icon: "orca",
  boot: () => followPhoneTasks(),
  launch: (ctx) => launchWorkerAppWindow(ctx, { createWorker, windowId: "orca:main", title: "Orca", iconLetter: "O", icon: "orca" }),
};

export default orcaApp;
