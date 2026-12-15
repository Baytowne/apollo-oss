import { checkImage, imageName, MAX_IMAGE_BYTES, type ToolContext, type ToolResult } from "@apollo/plugin-sdk";

const CAPTION_MAX = 200;

/** A picture for the owner only: the core stores and shows it, and never sends its pixels to the model. */
export async function redzonePost(input: unknown, ctx: ToolContext): Promise<ToolResult> {
  const p = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (typeof p.path !== "string" || !p.path.trim()) throw new Error("path is required");
  if (typeof p.caption !== "string" || !p.caption.trim()) throw new Error("caption is required");
  const absolute = /^([/\\]|[A-Za-z]:[/\\])/.test(p.path);
  const path = absolute || !ctx.projectRoot ? p.path : `${ctx.projectRoot}/${p.path}`;
  const img = checkImage(await ctx.runner.readFile(path, { encoding: "base64", maxBytes: MAX_IMAGE_BYTES }), path);
  return {
    output: `Posted ${path} to the owner: ${p.caption.trim().slice(0, CAPTION_MAX)}`,
    images: [{ name: imageName(path), mimeType: img.mimeType, dataBase64: img.dataBase64 }],
    imagesDisplayOnly: true,
    locations: [path],
  };
}
