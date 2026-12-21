import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { createDocumentUploadUrl } from "@/lib/storage/supabase";
import { buildStoragePath } from "@/lib/storage/storagePath";

// Passo 1 do envio de arquivo grande: devolve o endereço pra o navegador subir o arquivo direto no
// Storage. O passo 2 (registrar o documento) é a própria rota de upload de cada tela.
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const fileName = typeof body?.fileName === "string" ? body.fileName.trim() : "";
  if (!fileName) {
    return NextResponse.json({ error: "Nome do arquivo ausente." }, { status: 400 });
  }

  const storagePath = buildStoragePath(session.companyId, fileName);
  try {
    const signedUrl = await createDocumentUploadUrl(storagePath);
    return NextResponse.json({ storagePath, signedUrl });
  } catch {
    return NextResponse.json({ error: "Não foi possível preparar o envio. Tente de novo." }, { status: 500 });
  }
}
