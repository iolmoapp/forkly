/** Converts UserMessage or canonical timeline images & attachments into Paseo ComposerAttachment items. */
export function buildComposerAttachments(
  images?: readonly unknown[],
  attachments?: readonly unknown[],
): unknown[] {
  const result: unknown[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (key: string, item: unknown) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    result.push(item);
  };

  if (Array.isArray(images)) {
    for (const raw of images) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const img = raw as Record<string, unknown>;
      if (
        typeof img.id === "string" &&
        typeof img.path === "string" &&
        typeof img.fileName === "string"
      ) {
        // Daemon-uploaded image -> RestoredAttachmentPill renders thumbnail + lightbox and resends cleanly.
        pushUnique(`uploaded_file:${img.id}`, {
          kind: "agent_attachment",
          attachment: {
            type: "uploaded_file",
            id: img.id,
            fileName: img.fileName,
            mimeType: typeof img.mimeType === "string" && img.mimeType ? img.mimeType : "image/png",
            size: typeof img.size === "number" && Number.isFinite(img.size) ? img.size : 0,
            path: img.path,
            role: "image",
          },
        });
      } else if (
        typeof img.id === "string" &&
        typeof img.storageType === "string" &&
        typeof img.storageKey === "string"
      ) {
        pushUnique(`image:${img.id}`, {
          kind: "image",
          metadata: {
            id: img.id,
            mimeType: typeof img.mimeType === "string" ? img.mimeType : "image/png",
            storageType: img.storageType,
            storageKey: img.storageKey,
            createdAt: typeof img.createdAt === "number" ? img.createdAt : Date.now(),
            ...(typeof img.fileName === "string" || img.fileName === null
              ? { fileName: img.fileName }
              : {}),
            ...(typeof img.byteSize === "number" || img.byteSize === null
              ? { byteSize: img.byteSize }
              : {}),
          },
        });
      }
    }
  }

  if (Array.isArray(attachments)) {
    for (let i = 0; i < attachments.length; i += 1) {
      const raw = attachments[i];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const att = raw as Record<string, unknown>;
      if (typeof att.type !== "string" || !att.type) continue;
      // Restore workspace file/folder attachments as native `workspace_file` composer chips.
      if (att.type === "text" && typeof att.text === "string") {
        const wsMatch = /^Workspace file: (.+?)(?:\nLines: (\d+)-(\d+))?$/.exec(att.text.trim());
        if (wsMatch?.[1]) {
          const wsPath = wsMatch[1].trim();
          const startLine = wsMatch[2] ? Number(wsMatch[2]) : null;
          const endLine = wsMatch[3] ? Number(wsMatch[3]) : null;
          const selection =
            startLine && endLine && Number.isInteger(startLine) && Number.isInteger(endLine)
              ? { kind: "line_range", startLine, endLine }
              : { kind: "whole_file" };
          pushUnique(`workspace_file:${wsPath}:${startLine ?? ""}-${endLine ?? ""}`, {
            kind: "workspace_file",
            path: wsPath,
            selection,
          });
          continue;
        }
      }
      const key =
        att.type === "uploaded_file" && typeof att.id === "string"
          ? `uploaded_file:${att.id}`
          : `${att.type}:${typeof att.number === "number" ? att.number : typeof att.url === "string" ? att.url : i}`;
      pushUnique(key, {
        kind: "agent_attachment",
        attachment: att,
      });
    }
  }

  return result;
}

function composerAttachmentDedupeKey(raw: unknown, fallbackIdx: number): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `raw:${fallbackIdx}`;
  const rec = raw as Record<string, unknown>;
  if (rec.kind === "workspace_file" && typeof rec.path === "string") {
    const sel = rec.selection as { kind?: string; startLine?: number; endLine?: number } | undefined;
    const range =
      sel?.kind === "line_range" && sel.startLine && sel.endLine
        ? `${sel.startLine}-${sel.endLine}`
        : "whole";
    return `workspace_file:${rec.path.trim()}:${range}`;
  }
  if (rec.kind === "image") {
    const meta = rec.metadata as { id?: string } | undefined;
    if (meta?.id) return `image:${meta.id}`;
  }
  if (rec.kind === "file") {
    const att = rec.attachment as { id?: string } | undefined;
    if (att?.id) return `uploaded_file:${att.id}`;
  }
  if (rec.kind === "agent_attachment") {
    const att = rec.attachment as Record<string, unknown> | undefined;
    if (att?.type === "uploaded_file" && typeof att.id === "string") {
      return `uploaded_file:${att.id}`;
    }
    if (att?.type === "text" && typeof att.text === "string") {
      const wsMatch = /^Workspace file: (.+?)(?:\nLines: (\d+)-(\d+))?$/.exec(att.text.trim());
      if (wsMatch?.[1]) {
        const range = wsMatch[2] && wsMatch[3] ? `${wsMatch[2]}-${wsMatch[3]}` : "whole";
        return `workspace_file:${wsMatch[1].trim()}:${range}`;
      }
      return `text:${att.text.trim()}`;
    }
  }
  return `other:${fallbackIdx}:${JSON.stringify(rec)}`;
}

interface ImageAttachmentSignature {
  id: string | null;
  fileName: string | null;
  mimeType: string | null;
  size: number | null;
}

function extractImageSignature(raw: unknown): ImageAttachmentSignature | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.kind === "image") {
    const meta = rec.metadata as Record<string, unknown> | undefined;
    if (!meta || typeof meta !== "object") return null;
    return {
      id: typeof meta.id === "string" && meta.id.trim() ? meta.id.trim() : null,
      fileName:
        typeof meta.fileName === "string" && meta.fileName.trim()
          ? meta.fileName.trim().toLowerCase()
          : null,
      mimeType:
        typeof meta.mimeType === "string" && meta.mimeType.trim()
          ? meta.mimeType.trim().toLowerCase()
          : null,
      size:
        typeof meta.byteSize === "number" && Number.isFinite(meta.byteSize) && meta.byteSize > 0
          ? meta.byteSize
          : null,
    };
  }
  if (rec.kind === "agent_attachment") {
    const att = rec.attachment as Record<string, unknown> | undefined;
    if (!att || att.type !== "uploaded_file") return null;
    const mime =
      typeof att.mimeType === "string" && att.mimeType.trim()
        ? att.mimeType.trim().toLowerCase()
        : null;
    if (att.role !== "image" && (!mime || !mime.startsWith("image/"))) return null;
    return {
      id: typeof att.id === "string" && att.id.trim() ? att.id.trim() : null,
      fileName:
        typeof att.fileName === "string" && att.fileName.trim()
          ? att.fileName.trim().toLowerCase()
          : null,
      mimeType: mime,
      size:
        typeof att.size === "number" && Number.isFinite(att.size) && att.size > 0
          ? att.size
          : null,
    };
  }
  if (rec.kind === "file") {
    const att = rec.attachment as Record<string, unknown> | undefined;
    if (!att || typeof att !== "object") return null;
    const mime =
      typeof att.mimeType === "string" && att.mimeType.trim()
        ? att.mimeType.trim().toLowerCase()
        : null;
    if (!mime || !mime.startsWith("image/")) return null;
    return {
      id: typeof att.id === "string" && att.id.trim() ? att.id.trim() : null,
      fileName:
        typeof att.fileName === "string" && att.fileName.trim()
          ? att.fileName.trim().toLowerCase()
          : null,
      mimeType: mime,
      size:
        typeof att.size === "number" && Number.isFinite(att.size) && att.size > 0
          ? att.size
          : null,
    };
  }
  return null;
}

/** Merges client-captured and server-recovered composer attachments without duplicating images across local/uploaded shapes. */
export function mergeComposerAttachments(
  primary: readonly unknown[],
  secondary: readonly unknown[],
): unknown[] {
  if (secondary.length === 0) return [...primary];
  if (primary.length === 0) return [...secondary];
  const merged: unknown[] = [];
  const seen = new Set<string>();
  const unmatchedPrimaryImages: ImageAttachmentSignature[] = [];

  const pushPrimary = (item: unknown, idx: number) => {
    const key = composerAttachmentDedupeKey(item, idx);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(item);
    const sig = extractImageSignature(item);
    if (sig) unmatchedPrimaryImages.push(sig);
  };
  primary.forEach((item, idx) => pushPrimary(item, idx));

  const primaryImageCount = unmatchedPrimaryImages.length;
  const secondaryImageCount = secondary.reduce<number>(
    (count, item) => count + (extractImageSignature(item) ? 1 : 0),
    0,
  );

  // Match client-side `kind: "image"` items against daemon-side `uploaded_file` twins 1-to-1
  // so rewinding/forking a freshly sent image never duplicates the pill in the composer.
  const consumeMatchingPrimaryImage = (sec: ImageAttachmentSignature): boolean => {
    if (unmatchedPrimaryImages.length === 0) return false;
    const findAndRemove = (pred: (p: ImageAttachmentSignature) => boolean): boolean => {
      const matchIdx = unmatchedPrimaryImages.findIndex(pred);
      if (matchIdx < 0) return false;
      unmatchedPrimaryImages.splice(matchIdx, 1);
      return true;
    };
    if (sec.id && findAndRemove((p) => p.id === sec.id)) return true;
    if (
      sec.fileName &&
      findAndRemove(
        (p) =>
          p.fileName === sec.fileName &&
          (!p.mimeType || !sec.mimeType || p.mimeType === sec.mimeType) &&
          (!p.size || !sec.size || p.size === sec.size),
      )
    ) {
      return true;
    }
    if (
      sec.size &&
      findAndRemove(
        (p) =>
          p.size === sec.size &&
          (!p.mimeType || !sec.mimeType || p.mimeType === sec.mimeType),
      )
    ) {
      return true;
    }
    if (primaryImageCount >= secondaryImageCount) {
      if (findAndRemove((p) => !p.mimeType || !sec.mimeType || p.mimeType === sec.mimeType)) {
        return true;
      }
      unmatchedPrimaryImages.shift();
      return true;
    }
    return false;
  };

  secondary.forEach((item, idx) => {
    const key = composerAttachmentDedupeKey(item, primary.length + idx);
    if (seen.has(key)) return;
    const secImg = extractImageSignature(item);
    if (secImg && consumeMatchingPrimaryImage(secImg)) return;
    seen.add(key);
    merged.push(item);
  });
  return merged;
}
