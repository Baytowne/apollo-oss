import { definePlugin } from "@apollo/plugin-sdk";
import { createSshRunnerProvider } from "./ssh.js";

definePlugin({ runner: () => createSshRunnerProvider() });
