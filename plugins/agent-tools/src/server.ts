import { definePlugin } from "@apollo/plugin-sdk";
import { bash } from "./tools/bash.js";
import { editFile, listDir, readFile, viewImage, writeFile } from "./tools/files.js";
import { viewVideo } from "./tools/video.js";
import { glob, grep, protectHome } from "./tools/search.js";

definePlugin({
  activate(ctx) {
    if (typeof ctx.settings.homeDir === "string" && ctx.settings.homeDir) protectHome(ctx.settings.homeDir);
  },
  tools: { read_file: readFile, view_image: viewImage, view_video: viewVideo, write_file: writeFile, edit_file: editFile, list_dir: listDir, glob, grep, bash },
});
