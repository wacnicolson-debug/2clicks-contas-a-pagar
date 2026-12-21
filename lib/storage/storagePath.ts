import { randomUUID } from "crypto";

// A chave do Supabase Storage não aceita acento/espaço/etc (dá "Invalid key")
// — sanitiza só o nome usado no caminho de armazenamento. O nome original
// (com acento e espaço) continua intacto em `originalFilename`, exibido
// normalmente pro usuário.
export function buildStoragePath(companyId: string, fileName: string): string {
  const safeFileName = fileName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9.\-_]/g, "_");
  return `${companyId}/${randomUUID()}-${safeFileName}`;
}
