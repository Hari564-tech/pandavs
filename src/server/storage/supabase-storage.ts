import { ValidationError } from "../errors/index.ts";

const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // docx
  "application/vnd.openxmlformats-officedocument.presentationml.presentation", // pptx
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", // xlsx
  "image/png",
  "image/jpeg",
  "image/svg+xml",
  "text/plain",
  "text/markdown",
]);

const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25MB (aligned with PresignUploadSchema)
const DANGEROUS_EXTENSIONS = /\.(exe|bat|cmd|sh|bin|dll|so|msi|vbs|ps1|html|htm|js|mjs|cjs)$/i;

type LocalStoredBlob = {
  mimeType: string;
  base64: string;
};

const globalStorageRef = globalThis as typeof globalThis & {
  __teamhubLocalBlobStore__?: Map<string, LocalStoredBlob>;
};

function getLocalBlobStore(): Map<string, LocalStoredBlob> {
  globalStorageRef.__teamhubLocalBlobStore__ ??= new Map<string, LocalStoredBlob>();
  return globalStorageRef.__teamhubLocalBlobStore__;
}

function getSupabaseCredentials(): { supabaseUrl: string; serviceKey: string } | null {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.SUPABASE_KEY?.trim();

  if (!supabaseUrl || !serviceKey) {
    return null;
  }
  return { supabaseUrl, serviceKey };
}

/**
 * Prevents Stored XSS via malicious SVG uploads containing scripts, inline JS URIs,
 * event handlers (`onload`, `onerror`, etc.), or embedded `<foreignObject>`.
 */
function assertSafeSvgContent(buffer: Buffer) {
  const text = buffer.toString("utf-8");
  const dangerousSvgPattern =
    /<\s*script\b|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|<\s*foreignObject\b|<\s*iframe\b|\bon[a-z]+\s*=/i;
  if (dangerousSvgPattern.test(text)) {
    throw new ValidationError(
      "SVG file rejected: active scripts, event handlers, and embedded HTML are prohibited.",
    );
  }
}

export const StorageService = {
  validateFile(mimeType: string, sizeBytes: number, filename?: string) {
    if (filename && DANGEROUS_EXTENSIONS.test(filename)) {
      throw new ValidationError("Executable and script file extensions are prohibited.");
    }
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      throw new ValidationError(
        `Unsupported file type: ${mimeType}. Allowed: PDF, DOCX, PPTX, XLSX, PNG, JPG, SVG, TXT, MD.`,
      );
    }
    if (sizeBytes > MAX_FILE_SIZE) {
      throw new ValidationError("File size exceeds 25MB limit.");
    }
  },

  async uploadAvatarDirect(data: {
    userId: string;
    buffer: Buffer;
    mimeType: string;
    filename: string;
  }) {
    if (!["image/jpeg", "image/png", "image/webp", "image/gif", "image/svg+xml"].includes(data.mimeType)) {
      throw new ValidationError(`Unsupported avatar type: ${data.mimeType}. Allowed: JPG, PNG, WEBP, GIF, SVG.`);
    }
    if (DANGEROUS_EXTENSIONS.test(data.filename)) {
      throw new ValidationError("Executable and script file extensions are prohibited.");
    }
    if (data.buffer.length > 5 * 1024 * 1024) {
      throw new ValidationError("Avatar file size exceeds 5MB limit.");
    }
    if (data.mimeType === "image/svg+xml") {
      assertSafeSvgContent(data.buffer);
    }

    const safeName = data.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const ext = safeName.split(".").pop() || "png";
    const storagePath = `avatars/${data.userId}/${Date.now()}_avatar.${ext}`;

    const creds = getSupabaseCredentials();
    if (creds) {
      try {
        const { createClient } = await import("@supabase/supabase-js");
        const supabase = createClient(creds.supabaseUrl, creds.serviceKey);

        const { error } = await supabase.storage
          .from("documents")
          .upload(storagePath, data.buffer, {
            contentType: data.mimeType,
            upsert: true,
          });

        if (error) throw error;

        const publicUrl = `${creds.supabaseUrl}/storage/v1/object/public/documents/${storagePath}`;
        return {
          storagePath,
          publicUrl,
        };
      } catch (err) {
        console.warn("[storage] Supabase avatar upload unavailable, falling back to inline data URL:", err);
      }
    }

    const dataUrl = `data:${data.mimeType};base64,${data.buffer.toString("base64")}`;
    getLocalBlobStore().set(storagePath, {
      mimeType: data.mimeType,
      base64: data.buffer.toString("base64"),
    });
    return {
      storagePath,
      publicUrl: dataUrl,
    };
  },

  async uploadDocumentDirect(data: {
    projectId: string;
    buffer: Buffer;
    mimeType: string;
    filename: string;
  }) {
    this.validateFile(data.mimeType, data.buffer.length, data.filename);
    if (data.mimeType === "image/svg+xml") {
      assertSafeSvgContent(data.buffer);
    }

    const safeName = data.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const storagePath = `projects/${data.projectId}/${Date.now()}_${safeName}`;

    const creds = getSupabaseCredentials();
    if (creds) {
      try {
        const { createClient } = await import("@supabase/supabase-js");
        const supabase = createClient(creds.supabaseUrl, creds.serviceKey);

        const { error } = await supabase.storage
          .from("documents")
          .upload(storagePath, data.buffer, {
            contentType: data.mimeType,
            upsert: true,
          });

        if (error) throw error;

        const publicUrl = `${creds.supabaseUrl}/storage/v1/object/public/documents/${storagePath}`;
        return {
          storagePath,
          publicUrl,
          sizeBytes: data.buffer.length,
        };
      } catch (err) {
        console.warn("[storage] Supabase document upload unavailable, using in-memory fallback store:", err);
      }
    }

    const base64 = data.buffer.toString("base64");
    getLocalBlobStore().set(storagePath, {
      mimeType: data.mimeType,
      base64,
    });
    return {
      storagePath,
      publicUrl: `data:${data.mimeType};base64,${base64}`,
      sizeBytes: data.buffer.length,
    };
  },

  async createSignedUploadUrl(data: {
    projectId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
  }) {
    this.validateFile(data.mimeType, data.sizeBytes, data.filename);

    const safeName = data.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const storagePath = `projects/${data.projectId}/${Date.now()}_${safeName}`;

    const creds = getSupabaseCredentials();
    if (creds) {
      try {
        const { createClient } = await import("@supabase/supabase-js");
        const supabase = createClient(creds.supabaseUrl, creds.serviceKey);
        const { data: signed, error } = await supabase.storage
          .from("documents")
          .createSignedUploadUrl(storagePath);

        if (error) throw error;
        return {
          uploadUrl: signed.signedUrl,
          token: signed.token,
          storagePath,
        };
      } catch (err) {
        console.warn("[storage] Supabase storage error, using local fallback upload URL:", err);
      }
    }

    return {
      uploadUrl: `/api/v1/files/local-upload?path=${encodeURIComponent(storagePath)}`,
      token: "local-dev-token",
      storagePath,
    };
  },

  async createSignedAvatarUploadUrl(data: {
    userId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
  }) {
    if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(data.mimeType)) {
      throw new ValidationError(`Unsupported avatar type: ${data.mimeType}. Allowed: JPG, PNG, WEBP, GIF.`);
    }
    if (DANGEROUS_EXTENSIONS.test(data.filename)) {
      throw new ValidationError("Executable and script file extensions are prohibited.");
    }
    if (data.sizeBytes > 5 * 1024 * 1024) {
      throw new ValidationError("Avatar file size exceeds 5MB limit.");
    }
    const safeName = data.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const ext = safeName.split(".").pop() || "png";
    const storagePath = `avatars/${data.userId}/${Date.now()}_avatar.${ext}`;

    const creds = getSupabaseCredentials();
    if (creds) {
      try {
        const { createClient } = await import("@supabase/supabase-js");
        const supabase = createClient(creds.supabaseUrl, creds.serviceKey);
        const { data: signed, error } = await supabase.storage
          .from("documents")
          .createSignedUploadUrl(storagePath);

        if (error) throw error;
        const publicUrl = `${creds.supabaseUrl}/storage/v1/object/public/documents/${storagePath}`;
        return {
          uploadUrl: signed.signedUrl,
          token: signed.token,
          storagePath,
          publicUrl,
        };
      } catch (err) {
        console.warn("[storage] Supabase storage avatar error, using fallback:", err);
      }
    }

    return {
      uploadUrl: `/api/v1/files/local-upload?path=${encodeURIComponent(storagePath)}`,
      token: "local-dev-token",
      storagePath,
      publicUrl: `/local-avatar/${storagePath}`,
    };
  },

  async createSignedDownloadUrl(storagePath: string) {
    const localEntry = getLocalBlobStore().get(storagePath);
    if (localEntry) {
      return `data:${localEntry.mimeType};base64,${localEntry.base64}`;
    }

    const creds = getSupabaseCredentials();
    if (creds) {
      try {
        const { createClient } = await import("@supabase/supabase-js");
        const supabase = createClient(creds.supabaseUrl, creds.serviceKey);
        const { data, error } = await supabase.storage
          .from("documents")
          .createSignedUrl(storagePath, 3600); // 1 hour

        if (!error && data?.signedUrl) return data.signedUrl;
      } catch (err) {
        console.warn("[storage] Supabase download URL error:", err);
      }
      return `${creds.supabaseUrl}/storage/v1/object/public/documents/${storagePath}`;
    }

    // Fallback for seeded document specs when external object storage is not configured
    const fileName = storagePath.split("/").pop() || "specification.txt";
    const placeholder = `TeamHub Specification Artifact: ${fileName}\nStorage Path: ${storagePath}\n`;
    return `data:text/plain;charset=utf-8,${encodeURIComponent(placeholder)}`;
  },

  async deleteFile(storagePath: string) {
    getLocalBlobStore().delete(storagePath);

    const creds = getSupabaseCredentials();
    if (!creds) return;

    try {
      const { createClient } = await import("@supabase/supabase-js");
      const supabase = createClient(creds.supabaseUrl, creds.serviceKey);
      await supabase.storage.from("documents").remove([storagePath]);
    } catch (err) {
      console.warn("[storage] Supabase remove file error:", err);
    }
  },
};
