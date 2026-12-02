import React, { useEffect, useRef, useState } from 'react';
import { FileText, Film, ImageIcon, Loader2, Paperclip, X } from 'lucide-react';
import {
  isWorkbenchTextContent,
  isWorkbenchTextFile,
  isWorkbenchVideoType,
  WORKBENCH_ATTACHMENT_EXTENSIONS,
  WORKBENCH_IMAGE_TYPES,
  WORKBENCH_MAX_TEXT_BYTES,
  WORKBENCH_MAX_VIDEO_BYTES,
  WORKBENCH_TEXT_EXTENSIONS,
  WORKBENCH_TEXT_TYPE,
  WORKBENCH_VIDEO_TYPES,
  type WorkbenchAttachment,
} from '@talyn/shared';
import { downscaleImage } from '../../lib/imageDownscale';
import { attachmentPreview, rememberAttachmentBlob, rememberAttachmentPreview } from '../../lib/attachmentPreviews';
import type { WorkbenchOps } from '../../lib/workbenchOps';
import { toast } from '../../stores/toast';

const LARGE_PNG_BYTES = 1.5 * 1024 * 1024;
// A file in the message itself counts against the 2 MB JSON body of the send.
const INLINE_PNG_BYTES = 512 * 1024;
const INLINE_MESSAGE_BASE64 = 1.5 * 1024 * 1024;
const MESSAGE_FULL = 'The message cannot carry more files. Send it, then attach the file to the next message.';
const TEXT_TYPES = ['text/*', ...WORKBENCH_TEXT_EXTENSIONS.map((extension) => `.${extension}`)];
const IMAGE_AND_TEXT_TYPES = [...WORKBENCH_IMAGE_TYPES, ...TEXT_TYPES].join(',');
const ALL_TYPES = [...WORKBENCH_IMAGE_TYPES, ...WORKBENCH_VIDEO_TYPES, '.mov', '.m4v', ...TEXT_TYPES].join(',');
const UNSUPPORTED_FILE = 'Only images, videos and text files can be attached.';

/** A file the composer takes: a text file, an image (any type the browser decodes) or a video. */
const isAttachable = (file: Pick<File, 'name' | 'type'>) =>
  isWorkbenchTextFile(file) || file.type.startsWith('image/') || file.type.startsWith('video/') || videoUploadType(file) !== null;

/**
 * The upload type of a video file, or null when the session cannot take it.
 * Some systems give `.mov` and `.m4v` files no type or a vendor type, so the extension decides then.
 */
export function videoUploadType(file: Pick<File, 'name' | 'type'>): string | null {
  const declared = file.type.toLowerCase() === 'video/x-m4v' ? 'video/mp4' : file.type.toLowerCase();
  if (isWorkbenchVideoType(declared)) return declared;
  if (declared && declared !== 'application/octet-stream' && !declared.startsWith('video/')) return null;
  const extension = file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
  const byName = WORKBENCH_ATTACHMENT_EXTENSIONS[extension];
  return byName && isWorkbenchVideoType(byName) ? byName : null;
}

const isVideoFile = (file: File) =>
  file.type.startsWith('video/') || (!file.type.startsWith('image/') && videoUploadType(file) !== null);

function blobBytes(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsArrayBuffer(blob);
  });
}

/** The file as base64, after checks that it is UTF-8 text within the limit. */
export async function readTextAttachment(file: Blob): Promise<string> {
  if (file.size > WORKBENCH_MAX_TEXT_BYTES) throw new Error('The file is larger than 1 MB.');
  const bytes = new Uint8Array(await blobBytes(file));
  if (!isWorkbenchTextContent(bytes)) throw new Error('The file is not UTF-8 text.');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * True when the sandbox could not take a file now (it is off, waking or being
 * replaced). The message can still carry the file.
 */
export function sandboxNotReady(err: unknown): boolean {
  const { status, code } = (err ?? {}) as { status?: unknown; code?: unknown };
  if (status === 409) return code === 'not_ready' || code === 'sandbox_gone';
  if (status === 503) return code === 'sandbox_waking' || code === 'fleet_unavailable';
  return false;
}

/**
 * `waiting` is set when the sandbox cannot take a file now, but the session
 * still takes a message (archived, starting, moving or replaced). An image or
 * a text file then goes inline in the message, and the backend writes it to
 * the sandbox when the turn starts. A video is too large for a message, so
 * `waiting.video` tells the person when to attach it.
 */
export function useComposerImages(runtime: 'sandbox' | 'local', ops?: WorkbenchOps, waiting?: { video: string }) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [attachments, setAttachments] = useState<WorkbenchAttachment[]>([]);
  const [pendingUploads, setPendingUploads] = useState(0);
  const [failedUploads, setFailedUploads] = useState(0);
  // The attachments with the ones added in this batch, before React renders them.
  const latest = useRef(attachments);
  latest.current = attachments;

  const add = (attachment: WorkbenchAttachment) => {
    latest.current = [...latest.current, attachment];
    setAttachments((current) => [...current, attachment]);
  };

  /**
   * Uploads the file to the sandbox, or keeps it in the message (`inline`).
   * `blob`, when set, is the upload body.
   */
  const put = async (
    { name, mimeType, dataBase64, blob }: { name: string; mimeType: string; dataBase64: string; blob?: Blob },
    inline: boolean,
  ): Promise<WorkbenchAttachment> => {
    if (ops && !inline) return ops.attach(blob ? { name, mimeType, blob } : { name, mimeType, dataBase64 });
    const carried = latest.current.reduce((total, current) => total + (current.dataBase64?.length ?? 0), 0);
    if (runtime === 'sandbox' && carried + dataBase64.length > INLINE_MESSAGE_BASE64) throw new Error(MESSAGE_FULL);
    return { name, mimeType, dataBase64 };
  };

  /** Runs `attach`, and again inline when the sandbox refuses the upload because it is not ready. */
  const orInline = async (attach: (inline: boolean) => Promise<void>, inline: boolean) => {
    try {
      await attach(inline);
    } catch (err) {
      if (inline || runtime !== 'sandbox' || !sandboxNotReady(err)) throw err;
      await attach(true);
    }
  };

  const attachFiles = async (files: File[]) => {
    if (files.length === 0) return;
    const closed = Boolean(ops && (ops.unavailable || !ops.canAttach));
    if (closed && !waiting) {
      toast.error('Could not attach the file', ops?.unavailable ?? 'Attachments are unavailable.');
      return;
    }
    // Without ops (a new session) or while the sandbox waits, the file goes in the message.
    const inline = !ops || closed;
    setPendingUploads((count) => count + files.length);
    for (const file of files) {
      if (isWorkbenchTextFile(file)) {
        try {
          await orInline((asInline) => attachText(file, asInline), inline);
        } catch (err) {
          setFailedUploads((count) => count + 1);
          toast.error('Could not attach the file', err instanceof Error ? err.message : undefined);
        } finally {
          setPendingUploads((count) => count - 1);
        }
        continue;
      }
      if (!isAttachable(file)) {
        setFailedUploads((count) => count + 1);
        toast.error('Could not attach the file', UNSUPPORTED_FILE);
        setPendingUploads((count) => count - 1);
        continue;
      }
      if (isVideoFile(file)) {
        try {
          if (closed && waiting) throw new Error(waiting.video);
          await attachVideo(file);
        } catch (err) {
          setFailedUploads((count) => count + 1);
          toast.error('Could not attach the video', err instanceof Error ? err.message : undefined);
        } finally {
          setPendingUploads((count) => count - 1);
        }
        continue;
      }
      try {
        await orInline((asInline) => attachImage(file, asInline), inline);
      } catch (err) {
        setFailedUploads((count) => count + 1);
        toast.error('Could not attach the image', err instanceof Error ? err.message : undefined);
      } finally {
        setPendingUploads((count) => count - 1);
      }
    }
  };

  // An image in the message is encoded smaller, because the message body has a size limit.
  const attachImage = async (file: File, inline: boolean) => {
    let dataUrl = await downscaleImage(file, 1600);
    let mimeType = 'image/png';
    let name = file.name || 'pasted.png';
    const jpegAbove = inline ? INLINE_PNG_BYTES : LARGE_PNG_BYTES;
    if (runtime === 'sandbox' && atob(dataUrl.slice(dataUrl.indexOf(',') + 1)).length > jpegAbove) {
      dataUrl = await attachmentJpeg(dataUrl);
      mimeType = 'image/jpeg';
      name = name.replace(/\.[^.]+$/, '') + '.jpg';
    }
    const dataBase64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const attachment = await put({ name, mimeType, dataBase64 }, inline);
    if (attachment.path) rememberAttachmentPreview(attachment.path, dataUrl);
    add(attachment);
  };

  // A video goes up as it is: no re-encoding, and never inline, because the
  // JSON body of a message is capped far below a video's size.
  const attachVideo = async (file: File) => {
    const mimeType = videoUploadType(file);
    if (!mimeType) throw new Error('Only MP4, MOV and WebM videos can be attached.');
    if (!ops) throw new Error('Videos can be attached once the session has started.');
    if (file.size === 0) throw new Error('The video is empty.');
    if (file.size > WORKBENCH_MAX_VIDEO_BYTES) throw new Error('The video is larger than 50 MB.');
    const name = file.name || 'video';
    const attachment = await ops.attach({ name, mimeType, blob: file });
    if (attachment.path) rememberAttachmentBlob(attachment.path, file);
    add(attachment);
  };

  // A text file goes up as `text/plain` under its own name. The session gets
  // the path, and the agent reads the file.
  const attachText = async (file: File, inline: boolean) => {
    const dataBase64 = await readTextAttachment(file);
    const name = file.name || 'pasted.txt';
    add(await put({ name, mimeType: WORKBENCH_TEXT_TYPE, dataBase64, blob: file }, inline));
  };

  const onPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.items]
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null && isAttachable(file));
    if (files.length === 0) return;
    event.preventDefault();
    void attachFiles(files);
  };

  return {
    attachments, setAttachments, pendingUploads, failedUploads,
    fileInputRef, attachFiles, onPaste,
    clear: () => setAttachments([]),
  };
}

/**
 * Holds a send that the person asks for while files upload, and runs it when
 * the last upload ends. A failed upload cancels the send, so a message never
 * goes out without a file that the person attached.
 */
export function useSendAfterUploads(pendingUploads: number, failedUploads: number, send: () => void, resetKey: string) {
  // The failure count when the send was held, or null when no send waits.
  const [heldAt, setHeldAt] = useState<number | null>(null);
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => setHeldAt(null), [resetKey]);

  useEffect(() => {
    if (heldAt === null || pendingUploads > 0) return;
    setHeldAt(null);
    if (failedUploads > heldAt) toast.error('The message was not sent', 'A file did not upload. Your message is still in the composer.');
    else sendRef.current();
  }, [heldAt, pendingUploads, failedUploads]);

  return {
    held: heldAt !== null,
    hold: () => setHeldAt((current) => current ?? failedUploads),
    cancel: () => setHeldAt(null),
  };
}

const carriesFiles = (event: { dataTransfer: DataTransfer | null }) =>
  [...(event.dataTransfer?.types ?? [])].includes('Files');

/**
 * Makes an element a drop target for images from the OS or another app.
 * Drags without files (selected text, list reordering) pass through untouched.
 * A file dropped next to the zone is swallowed, so the browser does not open it in place of the app.
 */
export function useImageDropZone(onFiles: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);
  const depth = useRef(0);

  useEffect(() => {
    const guard = (event: DragEvent) => {
      if (!carriesFiles(event) || event.defaultPrevented) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    };
    const reset = () => { depth.current = 0; setDragging(false); };
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    window.addEventListener('drop', reset);
    window.addEventListener('dragend', reset);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
      window.removeEventListener('drop', reset);
      window.removeEventListener('dragend', reset);
    };
  }, []);

  const dropProps = {
    onDragEnter: (event: React.DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth.current += 1;
      setDragging(true);
    },
    onDragOver: (event: React.DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!carriesFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(false);
    },
    onDrop: (event: React.DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth.current = 0;
      setDragging(false);
      const files = [...event.dataTransfer.files];
      const attachable = files.filter(isAttachable);
      if (attachable.length > 0) onFiles(attachable);
      else if (files.length > 0) toast.error('Could not attach the file', UNSUPPORTED_FILE);
    },
  };

  return { dragging, dropProps };
}

export function ImageDropOverlay({ dragging, className }: { dragging: boolean; className?: string }) {
  if (!dragging) return null;
  return (
    <div
      data-attr="image-drop-overlay"
      className={`pointer-events-none absolute inset-0 z-20 flex items-center justify-center border-2 border-dashed border-primary/60 bg-background/80 ${className ?? ''}`}
    >
      <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
        <Paperclip className="h-4 w-4" /> Drop images, videos or text files to attach
      </span>
    </div>
  );
}

export function ImageAttachmentChips({
  attachments, pendingUploads, onRemove, sendHeld = false,
}: {
  attachments: WorkbenchAttachment[];
  pendingUploads: number;
  /** A send waits for the uploads to end. */
  sendHeld?: boolean;
  onRemove: (index: number) => void;
}) {
  if (attachments.length === 0 && pendingUploads === 0) return null;
  return (
    <div className="flex flex-wrap gap-1 px-2 pt-2">
      {attachments.map((attachment, index) => (
        <span key={`${attachment.path ?? attachment.name}-${index}`} className="inline-flex items-center gap-1.5 rounded bg-muted py-1 pl-1 pr-1.5 text-[11px]">
          <AttachmentThumbnail attachment={attachment} />
          {attachment.name}
          <button type="button" onClick={() => onRemove(index)} aria-label={`Remove ${attachment.name}`}>
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      {pendingUploads > 0 && <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px]"><Loader2 className="h-3 w-3 animate-spin" /> {sendHeld ? 'Uploading… The message sends after the upload.' : 'Uploading…'}</span>}
    </div>
  );
}

function composerPreview(attachment: WorkbenchAttachment): string | null {
  if (attachment.dataBase64) return `data:${attachment.mimeType};base64,${attachment.dataBase64}`;
  return attachment.path ? attachmentPreview(attachment.path) : null;
}

function AttachmentThumbnail({ attachment }: { attachment: WorkbenchAttachment }) {
  const [failed, setFailed] = useState(false);
  if (attachment.mimeType === WORKBENCH_TEXT_TYPE) {
    return (
      <span className="flex h-8 w-8 items-center justify-center rounded-sm bg-background" aria-label="Text file">
        <FileText className="h-3.5 w-3.5" />
      </span>
    );
  }
  if (isWorkbenchVideoType(attachment.mimeType)) {
    return (
      <span className="flex h-8 w-8 items-center justify-center rounded-sm bg-background" aria-label="Video">
        <Film className="h-3.5 w-3.5" />
      </span>
    );
  }
  const source = attachment.mimeType.startsWith('image/') && !failed ? composerPreview(attachment) : null;
  if (!source) {
    return (
      <span className="flex h-8 w-8 items-center justify-center rounded-sm bg-background">
        <ImageIcon className="h-3.5 w-3.5" />
      </span>
    );
  }
  return <img src={source} alt="" className="h-8 w-8 rounded-sm bg-background object-cover" onError={() => setFailed(true)} />;
}

/** `videos`: also offer videos. Only a started session can take one, so the new-session page leaves it off. */
export function ImageAttachButton({ inputRef, onFiles, videos = false }: { inputRef: React.RefObject<HTMLInputElement | null>; onFiles: (files: File[]) => void; videos?: boolean }) {
  const label = videos ? 'Attach images, videos or text files' : 'Attach images or text files';
  return (
    <>
      <input ref={inputRef} type="file" accept={videos ? ALL_TYPES : IMAGE_AND_TEXT_TYPES} multiple className="hidden" aria-label={videos ? 'Choose images, videos or text files' : 'Choose images or text files'} onChange={(event) => {
        onFiles([...(event.target.files ?? [])]);
        event.target.value = '';
      }} />
      <button type="button" onClick={() => inputRef.current?.click()} className="rounded p-1 hover:bg-accent" aria-label={label} title={label}>
        <Paperclip className="h-4 w-4" />
      </button>
    </>
  );
}

function attachmentJpeg(source: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      if (!context) return reject(new Error('Could not encode the image.'));
      context.drawImage(image, 0, 0);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    image.onerror = () => reject(new Error('Could not read the image.'));
    image.src = source;
  });
}
