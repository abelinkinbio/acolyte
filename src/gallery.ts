import type { ArtRecord } from "./store";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function piece(record: ArtRecord): string {
  const when = escapeHtml(record.created_at.replace("T", " ").replace(/\.\d+Z$/, " UTC").replace("Z", " UTC"));
  const prompt = escapeHtml(record.prompt);
  const style = record.style ? `<p class="style">${escapeHtml(record.style)}</p>` : "";
  const pinLabel = record.pinned ? "Queued for the TV" : "Resend to TV";
  return `<article class="piece">
    <a href="/img/${record.id}"><img src="/thumb/${record.id}" alt="${prompt}"></a>
    <p class="prompt">${prompt}</p>
    ${style}
    <p class="meta">${escapeHtml(record.model)} · ${record.width}×${record.height}${record.upscaled ? " · upscaled" : ""} · ${when}</p>
    <form method="post" action="/img/${record.id}/pin">
      <button type="submit" ${record.pinned ? "disabled" : ""}>${pinLabel}</button>
    </form>
    <form method="post" action="/img/${record.id}/delete" onsubmit="return confirm('Remove this piece from the gallery? The TV copy stays until the Mac prunes its own uploads.')">
      <button type="submit" class="quiet">Remove</button>
    </form>
  </article>`;
}

export function galleryPage(items: ArtRecord[], options: { cursor?: string; resent?: string }): string {
  const banner = options.resent
    ? `<p class="banner">Queued to show on the Frame. The Mac picks it up within a couple of minutes.</p>`
    : "";
  const body = items.length
    ? items.map(piece).join("\n")
    : `<p class="empty">No pieces yet. Send one from the Shortcut.</p>`;
  const next = options.cursor
    ? `<p class="more"><a href="/?cursor=${encodeURIComponent(options.cursor)}">Older pieces</a></p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Frame art</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body { margin: 0; font: 16px/1.4 system-ui, sans-serif; background: #16130f; color: #f4efe6; }
    main { max-width: 720px; margin: 0 auto; padding: 20px 16px 48px; }
    h1 { font-size: 1.4rem; font-weight: 650; margin: 0 0 8px; }
    .lede { margin: 0 0 20px; color: #cbbfaa; }
    .banner { background: #3d3424; padding: 12px 14px; border-radius: 12px; }
    .piece { margin: 0 0 28px; }
    img { width: 100%; aspect-ratio: 16/9; object-fit: cover; background: #2a241c; border-radius: 12px; display: block; }
    .prompt { margin: 10px 0 4px; }
    .style, .meta { margin: 0 0 8px; color: #b5a894; font-size: 0.9rem; }
    form { margin: 8px 0 0; }
    button { min-height: 44px; width: 100%; border: 0; border-radius: 12px; background: #f0d7a4; color: #241c10; font: inherit; font-weight: 650; }
    button.quiet { background: transparent; color: #cbbfaa; border: 1px solid #4a4034; font-weight: 500; }
    button:disabled { opacity: 0.6; }
    .empty { color: #cbbfaa; }
    a { color: #f0d7a4; }
  </style>
</head>
<body>
  <main>
    <h1>Frame art</h1>
    <p class="lede">Newest first. Resend asks the Mac to put that piece on the Frame.</p>
    ${banner}
    ${body}
    ${next}
  </main>
</body>
</html>`;
}
