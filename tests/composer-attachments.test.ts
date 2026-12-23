import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildComposerAttachments,
  mergeComposerAttachments,
} from "../shared/composer-attachments.ts";

describe("Composer attachment merging on Rewind & Fork", () => {
  it("deduplicates a client-side local image against its daemon-uploaded twin with a different ID", () => {
    const clientItems = buildComposerAttachments([
      {
        id: "local_img_1",
        mimeType: "image/png",
        storageType: "indexeddb",
        storageKey: "k1",
        fileName: "Screenshot 2026-12-23 alle 17.46.13.png",
        byteSize: 31341,
      },
    ]);
    const serverItems = buildComposerAttachments([
      {
        id: "upload_9a1b2c3d",
        mimeType: "image/png",
        fileName: "Screenshot 2026-12-23 alle 17.46.13.png",
        size: 31341,
        path: "/Users/test/.paseo/uploads/upload_9a1b2c3d/Screenshot 2026-12-23 alle 17.46.13.png",
      },
    ]);

    const merged = mergeComposerAttachments(clientItems, serverItems);
    assert.equal(merged.length, 1);
  });

  it("deduplicates image twins while preserving server-recovered Attachly workspace file pills", () => {
    const clientItems = buildComposerAttachments([
      {
        id: "local_img_2",
        mimeType: "image/png",
        storageType: "indexeddb",
        storageKey: "k2",
        fileName: null,
        byteSize: null,
      },
    ]);
    const serverItems = buildComposerAttachments(
      [
        {
          id: "upload_abc",
          mimeType: "image/png",
          fileName: "Screenshot.png",
          size: 12000,
          path: "/Users/test/.paseo/uploads/upload_abc/Screenshot.png",
        },
      ],
      [
        {
          type: "text",
          mimeType: "text/plain",
          title: "plugins.rtf",
          text: "Workspace file: /Users/test/Desktop/plugins.rtf",
        },
      ],
    );

    const merged = mergeComposerAttachments(clientItems, serverItems);
    assert.equal(merged.length, 2);
    assert.equal((merged[0] as { kind: string }).kind, "image");
    assert.equal((merged[1] as { kind: string }).kind, "workspace_file");
  });

  it("preserves intentional multiple images (2 distinct or 2 identical copies) without doubling", () => {
    const clientTwo = buildComposerAttachments([
      {
        id: "c1",
        mimeType: "image/png",
        storageType: "indexeddb",
        storageKey: "k1",
        fileName: "same.png",
        byteSize: 5000,
      },
      {
        id: "c2",
        mimeType: "image/png",
        storageType: "indexeddb",
        storageKey: "k2",
        fileName: "same.png",
        byteSize: 5000,
      },
    ]);
    const serverTwo = buildComposerAttachments([
      {
        id: "upload_1",
        mimeType: "image/png",
        fileName: "same.png",
        size: 5000,
        path: "/tmp/upload_1/same.png",
      },
      {
        id: "upload_2",
        mimeType: "image/png",
        fileName: "same.png",
        size: 5000,
        path: "/tmp/upload_2/same.png",
      },
    ]);

    const merged = mergeComposerAttachments(clientTwo, serverTwo);
    assert.equal(merged.length, 2);
  });

  it("falls back to server images when client had none", () => {
    const serverItems = buildComposerAttachments([
      {
        id: "upload_only",
        mimeType: "image/png",
        fileName: "shot.png",
        size: 9000,
        path: "/tmp/upload_only/shot.png",
      },
    ]);
    const merged = mergeComposerAttachments([], serverItems);
    assert.equal(merged.length, 1);
  });
});
