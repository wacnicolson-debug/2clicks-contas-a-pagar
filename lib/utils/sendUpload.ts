// Envio de arquivo das telas de upload. A Vercel recusa corpo de requisição acima de ~4,5 MB (resposta
// em texto puro, sem JSON), então arquivo maior que o limite abaixo sobe direto no Storage e a rota só
// registra o documento depois.
const DIRECT_UPLOAD_ABOVE = 3 * 1024 * 1024;

export type SendUploadResult =
  | { ok: true; documentId?: string }
  | { ok: false; error: string; duplicateDocumentId?: string };

async function readFailure(res: Response, fallback: string): Promise<SendUploadResult> {
  const body = await res.json().catch(() => ({}));
  if (typeof body?.error === "string" && body.error) {
    return { ok: false, error: body.error, duplicateDocumentId: body.duplicateDocumentId };
  }
  if (res.status === 413) return { ok: false, error: "Arquivo grande demais." };
  return { ok: false, error: `${fallback} (erro ${res.status})` };
}

export async function sendUpload(
  endpoint: string,
  file: File,
  fields: Record<string, string> = {}
): Promise<SendUploadResult> {
  try {
    if (file.size <= DIRECT_UPLOAD_ABOVE) {
      const formData = new FormData();
      formData.append("file", file);
      for (const [key, value] of Object.entries(fields)) formData.append(key, value);
      const res = await fetch(endpoint, { method: "POST", body: formData });
      if (!res.ok) return await readFailure(res, "Falha ao enviar.");
      const body = await res.json().catch(() => ({}));
      return { ok: true, documentId: body.documentId };
    }

    const prepare = await fetch("/api/storage/upload-url", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fileName: file.name }),
    });
    if (!prepare.ok) return await readFailure(prepare, "Falha ao preparar o envio.");
    const { storagePath, signedUrl } = await prepare.json();

    // Mesmo formato que o cliente do Supabase usa pra subir em endereço assinado.
    const upload = new FormData();
    upload.append("cacheControl", "3600");
    upload.append("", file);
    const stored = await fetch(signedUrl, { method: "PUT", body: upload });
    if (!stored.ok) {
      return {
        ok: false,
        error:
          stored.status === 413
            ? "Arquivo grande demais."
            : `Falha ao enviar o arquivo grande (erro ${stored.status}).`,
      };
    }

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        storagePath,
        fileName: file.name,
        mimeType: file.type || "application/octet-stream",
        ...fields,
      }),
    });
    if (!res.ok) return await readFailure(res, "Falha ao registrar o envio.");
    const body = await res.json().catch(() => ({}));
    return { ok: true, documentId: body.documentId };
  } catch {
    return { ok: false, error: "Falha ao enviar (sem conexão?)." };
  }
}
