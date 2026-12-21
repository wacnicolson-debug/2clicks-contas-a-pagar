import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { prisma } from "@/lib/db/prisma";
import { buildStoragePath } from "@/lib/storage/storagePath";
import { deleteDocumentFile, downloadDocumentFile, uploadDocumentFile } from "@/lib/storage/supabase";
import { parseUploadObservation } from "@/lib/utils/uploadObservation";

type UploadSession = { companyId: string; userId: string };
type UploadKind = "INVOICES" | "BANK_STATEMENT" | "PAYMENT_LIST";

export type ReceivedUpload =
  | { response: NextResponse }
  | { documentId: string; observation: string | null };

function fail(error: string, status: number, extra?: Record<string, unknown>) {
  return { response: NextResponse.json({ error, ...extra }, { status }) };
}

/**
 * Recebe um arquivo enviado por qualquer tela de upload (notas, extrato, relação de pagamentos) e
 * cria o Document. Aceita dois formatos:
 *  - multipart com o arquivo (arquivos pequenos: a Vercel só deixa passar ~4,5 MB por requisição);
 *  - JSON { storagePath, fileName, mimeType, observation } quando o navegador já subiu o arquivo
 *    direto no Storage (arquivos grandes) — aí o servidor só lê de lá.
 */
export async function receiveUpload(
  request: NextRequest,
  session: UploadSession,
  kind: UploadKind
): Promise<ReceivedUpload> {
  let fileName: string;
  let mimeType: string;
  let buffer: Buffer;
  let storagePath: string | null = null; // preenchido quando o arquivo já está no Storage
  let rawObservation: unknown;

  if ((request.headers.get("content-type") ?? "").includes("application/json")) {
    const body = await request.json().catch(() => null);
    fileName = typeof body?.fileName === "string" ? body.fileName : "";
    const path = typeof body?.storagePath === "string" ? body.storagePath : "";
    // Só aceita arquivo dentro da pasta da própria empresa.
    if (!fileName || !path.startsWith(`${session.companyId}/`) || path.includes("..")) {
      return fail("Envio inválido.", 400);
    }
    const registered = await prisma.document.findFirst({ where: { storagePath: path }, select: { id: true } });
    if (registered) {
      return fail("Esse arquivo já foi registrado.", 409, { duplicateDocumentId: registered.id });
    }
    try {
      buffer = await downloadDocumentFile(path);
    } catch {
      return fail("Não encontrei o arquivo enviado. Tente enviar de novo.", 400);
    }
    storagePath = path;
    mimeType = typeof body?.mimeType === "string" && body.mimeType ? body.mimeType : "application/octet-stream";
    rawObservation = body?.observation;
  } else {
    const formData = await request.formData();
    const file = formData.get("file");
    if (!(file instanceof File)) {
      return fail("Nenhum arquivo enviado.", 400);
    }
    fileName = file.name;
    mimeType = file.type || "application/octet-stream";
    buffer = Buffer.from(await file.arrayBuffer());
    rawObservation = formData.get("observation");
  }

  const contentHash = createHash("sha256").update(buffer).digest("hex");

  // Mesmo arquivo já enviado antes por essa empresa e ainda não deu erro —
  // provável duplo envio (duplo clique, reenvio por engano): recusa antes de
  // gastar IA e gerar as mesmas notas/lançamentos de novo.
  const duplicate = await prisma.document.findFirst({
    where: { companyId: session.companyId, contentHash, status: { not: "ERROR" } },
  });
  if (duplicate) {
    // O arquivo desse envio já está no Storage e nenhum documento aponta pra ele (checado acima): apaga.
    if (storagePath) await deleteDocumentFile(storagePath).catch(() => {});
    return fail(`Esse arquivo já foi enviado antes (${duplicate.originalFilename}).`, 409, {
      duplicateDocumentId: duplicate.id,
    });
  }

  if (!storagePath) {
    storagePath = buildStoragePath(session.companyId, fileName);
    await uploadDocumentFile({ storagePath, fileBuffer: buffer, mimeType });
  }

  const document = await prisma.document.create({
    data: {
      companyId: session.companyId,
      uploadedById: session.userId,
      originalFilename: fileName,
      storagePath,
      mimeType,
      contentHash,
      kind,
    },
  });

  return { documentId: document.id, observation: parseUploadObservation(rawObservation) };
}
