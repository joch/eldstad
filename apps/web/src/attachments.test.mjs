import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("chat attachments offer video selection, local previews and inline playback with original downloads", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, ws: false },
    appType: "custom",
  });
  try {
    const { AttachmentPicker, DraftAttachments, MessageAttachments } = await server.ssrLoadModule("/src/attachments.tsx");
    const render = (component, props) => renderToStaticMarkup(createElement(component, props));
    assert.match(render(AttachmentPicker, {}), /accept="image\/\*,video\/\*"/);

    const clip = { id: "clip", name: "clip.mp4", size: 1024, contentType: "video/mp4", preview: true };
    const draft = render(DraftAttachments, { attachments: [
      { id: clip.id, state: "ready", file: { type: clip.contentType }, attachment: clip, previewUrl: "blob:clip" },
    ] });
    assert.match(draft, /<video [^>]*src="blob:clip"/);
    assert.match(draft, /Remove clip.mp4/);

    const message = render(MessageAttachments, {
      attachments: [clip, { ...clip, id: "photo", name: "photo.png", contentType: "image/png" },
        { ...clip, id: "file", preview: false }],
      getUrl: (id, preview) => "/" + id + (preview ? "/preview" : ""),
    });
    assert.match(message, /<video [^>]*src="\/clip\/preview"[^>]*controls=""[^>]*playsInline=""/i);
    assert.doesNotMatch(message, /autoplay|\/file\/preview|Open clip.mp4/i);
    assert.match(message, /href="\/clip" download="clip.mp4"/);
    assert.match(message, /Open photo.png/);
    assert.match(message, /<img [^>]*src="\/photo\/preview"/);
  } finally {
    await server.close();
  }
});
