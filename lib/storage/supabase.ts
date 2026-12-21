import { createClient } from "@supabase/supabase-js";

const BUCKET = "documentos";

function getClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY não configurados (.env)"
    );
  }
  return createClient(url, key);
}

export async function uploadDocumentFile(params: {
  storagePath: string;
  fileBuffer: Buffer;
  mimeType: string;
}): Promise<void> {
  const supabase = getClient();
  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(params.storagePath, params.fileBuffer, {
      contentType: params.mimeType,
      upsert: false,
    });
  if (error) throw error;
}

// Endereço de envio direto: o navegador manda o arquivo pro Storage sem passar pelo servidor do app
// (a Vercel recusa corpo de requisição acima de ~4,5 MB, o que barrava PDFs maiores).
export async function createDocumentUploadUrl(storagePath: string): Promise<string> {
  const supabase = getClient();
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(storagePath);
  if (error) throw error;
  return data.signedUrl;
}

export async function deleteDocumentFile(storagePath: string): Promise<void> {
  const supabase = getClient();
  const { error } = await supabase.storage.from(BUCKET).remove([storagePath]);
  if (error) throw error;
}

export async function downloadDocumentFile(storagePath: string): Promise<Buffer> {
  const supabase = getClient();
  const { data, error } = await supabase.storage.from(BUCKET).download(storagePath);
  if (error) throw error;
  const arrayBuffer = await data.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/** Apaga arquivos do bucket de documentos; devolve quantos foram removidos. */
export async function removeDocumentFiles(storagePaths: string[]): Promise<number> {
  if (storagePaths.length === 0) return 0;
  const supabase = getClient();
  const { data, error } = await supabase.storage.from(BUCKET).remove(storagePaths);
  if (error) throw error;
  return data?.length ?? 0;
}
