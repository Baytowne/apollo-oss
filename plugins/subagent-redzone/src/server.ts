import { definePlugin } from "@apollo/plugin-sdk";
import { redzonePost } from "./post.js";

// Redzone's screens live in the clients, and its feed in the core (`redzone/feed`, off while this plugin is off).
definePlugin({ tools: { redzone_post: redzonePost } });
