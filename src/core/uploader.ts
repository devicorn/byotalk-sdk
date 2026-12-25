// Attachment uploads: request a signed upload, send the file straight to the media store, then complete.
import { ChatError } from "./errors.js";
import type { RestClient } from "./rest.js";
import type { Attachment, UploadInput } from "./types.js";
import { abortError, path } from "./util.js";

interface UploadTicket {
  attachmentId: string;
  /** POST + fields: multipart form (Cloudinary). PUT + headers: raw body (S3-compatible, Azure Blob). */
  upload: { method: "POST" | "PUT"; url: string; fields?: Record<string, string>; headers?: Record<string, string> };
}

const isBlob = (f: UploadInput): f is Blob => typeof Blob !== "undefined" && f instanceof Blob;

export class Uploader {
  constructor(private readonly rest: RestClient) {}

  async upload(conversationId: string, file: UploadInput, opts: { onProgress?: (p: number) => void; signal?: AbortSignal }): Promise<Attachment> {
    const name = isBlob(file) ? ((file as File).name ?? "file") : file.name;
    const type = isBlob(file) ? file.type || "application/octet-stream" : file.type;
    // React Native: read the file:// or content:// URI once, for the size and for a PUT body.
    const blob = isBlob(file) ? file : await readUri(file.uri);
    const size = blob?.size ?? 1;
    const ticket = await this.rest.request<UploadTicket>("POST", "/v1/uploads", {
      body: { conversationId, filename: name, size, contentType: type },
      signal: opts.signal,
    });
    if (ticket.upload.method === "PUT") {
      if (!blob) throw new ChatError({ code: "invalid_file", type: "invalid_request", message: `Could not read ${name}` });
      await send("PUT", ticket.upload.url, blob, ticket.upload.headers ?? {}, opts);
    } else {
      const form = new FormData();
      for (const [k, v] of Object.entries(ticket.upload.fields ?? {})) form.append(k, v);
      // React Native's FormData accepts { uri, name, type } objects.
      form.append("file", file as Blob, name);
      await send("POST", ticket.upload.url, form, {}, opts);
    }
    opts.onProgress?.(1);
    return this.rest.request<Attachment>("POST", path`/v1/uploads/${ticket.attachmentId}/complete`, { signal: opts.signal });
  }
}

async function readUri(uri: string): Promise<Blob | null> {
  try {
    return await (await fetch(uri)).blob();
  } catch {
    return null;
  }
}

/** XHR when available (upload progress), fetch otherwise. */
function send(
  method: "POST" | "PUT",
  url: string,
  body: FormData | Blob,
  headers: Record<string, string>,
  opts: { onProgress?: (p: number) => void; signal?: AbortSignal },
): Promise<void> {
  const XHR = (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest }).XMLHttpRequest;
  if (XHR && opts.onProgress) {
    return new Promise<void>((resolve, reject) => {
      if (opts.signal?.aborted) return reject(abortError());
      const xhr = new XHR();
      const abort = () => xhr.abort();
      xhr.open(method, url);
      for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
      xhr.upload.onprogress = (e) => e.lengthComputable && opts.onProgress!(e.loaded / e.total);
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(uploadError(xhr.status)));
      xhr.onerror = () => reject(uploadError());
      xhr.onabort = () => reject(abortError());
      xhr.onloadend = () => opts.signal?.removeEventListener("abort", abort);
      opts.signal?.addEventListener("abort", abort);
      xhr.send(body);
    });
  }
  return fetch(url, { method, body, headers, signal: opts.signal }).then(
    (res) => {
      if (!res.ok) throw uploadError(res.status);
    },
    (err) => {
      throw opts.signal?.aborted ? err : uploadError();
    },
  );
}

const uploadError = (status?: number) =>
  status === 413 || status === 400
    ? new ChatError({ code: "file_too_large", type: "payload_too_large", message: `Upload rejected (${status})`, status })
    : new ChatError({ code: "storage_unavailable", type: "unavailable", message: status ? `Upload failed (${status})` : "Upload failed", status });
