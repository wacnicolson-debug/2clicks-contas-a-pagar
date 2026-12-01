import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { prisma } from "@/lib/db/prisma";
import { resolveSupplier } from "@/lib/suppliers/resolveSupplier";
import { syncTransactionToSheet } from "@/lib/sheets/syncTransaction";
import { normalizeText } from "@/lib/utils/normalizeText";
import { adjustDueDate, withAdjustNote } from "@/lib/utils/businessDays";

type ManualBody = {
  kind: "FORNECEDOR" | "CLIENTE";
  supplierName: string;
  taxId?: string;
  amount: number;
  dueDate: string; // AAAA-MM-DD
  paymentStatus?: "PAGO" | "A_PAGAR"; // só faz sentido pra FORNECEDOR
  paymentMethod?: "BOLETO" | "PIX" | "DEBITO_CONTA"; // idem
  pixKey?: string;
  categoryName?: string;
  noteNumber?: string;
  // Observação livre — vai pra coluna Observações da planilha (ex: MRC, SANTA LUZIA)
  description?: string;
};

// Lançamento sem documento nenhum por trás — pra coisas que não têm nota/
// comprovante pra escanear (ex: um lançamento que precisou ser refeito à
// mão, um débito recorrente já conhecido). Mesmo efeito de um lançamento
// vindo de documento: ensina o perfil do fornecedor e sincroniza a planilha.
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  }

  const body = (await request.json()) as ManualBody;

  if (!body.supplierName?.trim() || !(body.amount > 0) || !body.dueDate) {
    return NextResponse.json(
      { error: "Preencha fornecedor/cliente, valor e data." },
      { status: 400 }
    );
  }

  const supplier = await resolveSupplier({
    companyId: session.companyId,
    nameRaw: body.supplierName.trim(),
    taxId: body.taxId?.trim() || null,
  });

  let categoryId: string | null = supplier.defaultCategoryId;
  if (body.categoryName?.trim()) {
    const name = body.categoryName.trim().toUpperCase();
    const normalizedName = normalizeText(name);
    const category =
      (await prisma.category.findUnique({
        where: { companyId_normalizedName: { companyId: session.companyId, normalizedName } },
      })) ??
      (await prisma.category.create({
        data: { companyId: session.companyId, name, normalizedName },
      }));
    categoryId = category.id;
  }

  // Regra da casa: despesa não é lançada sem categoria de custo (receita de cliente não tem).
  if (body.kind !== "CLIENTE" && !categoryId) {
    return NextResponse.json(
      { error: "Informe a categoria de custo — não dá pra lançar sem ela." },
      { status: 400 }
    );
  }

  // Grava o perfil aprendido, igual à tela de perguntas — a próxima vez que
  // esse nome aparecer (num documento, extrato ou relação), já vem pronto.
  const updatedSupplier = await prisma.supplier.update({
    where: { id: supplier.id },
    data: {
      kind: body.kind,
      defaultStatus: body.kind === "FORNECEDOR" ? body.paymentStatus : undefined,
      paymentMethod: body.kind === "FORNECEDOR" ? body.paymentMethod : undefined,
      pixKey: body.kind === "FORNECEDOR" && body.paymentMethod === "PIX" ? body.pixKey : undefined,
      defaultCategoryId: categoryId,
    },
  });

  // Vencimento em fim de semana/feriado passa pro próximo dia útil (só conta a pagar).
  // Já pago mantém a data real (ex: PIX feito num domingo).
  const adjusted =
    body.kind === "CLIENTE" || body.paymentStatus === "PAGO"
      ? { date: body.dueDate, note: null as string | null }
      : adjustDueDate(body.dueDate);

  const transaction = await prisma.transaction.create({
    data: {
      companyId: session.companyId,
      kind: body.kind === "CLIENTE" ? "RECEIVABLE" : "PAYABLE",
      supplierId: updatedSupplier.id,
      amount: body.amount,
      dueDate: new Date(adjusted.date),
      description: withAdjustNote(body.description, adjusted.note),
      paymentStatus: body.kind === "FORNECEDOR" ? body.paymentStatus : undefined,
      paymentMethod: body.kind === "FORNECEDOR" ? body.paymentMethod : undefined,
      pixKey: body.kind === "FORNECEDOR" && body.paymentMethod === "PIX" ? body.pixKey : undefined,
      categoryId,
      noteNumber: body.noteNumber?.trim() || null,
      paid: body.kind === "FORNECEDOR" && body.paymentStatus === "PAGO",
      createdByUserId: session.userId,
    },
  });

  const { duplicateOf } = await syncTransactionToSheet(transaction.id);
  if (duplicateOf) {
    return NextResponse.json(
      {
        error:
          "Já existe um lançamento igual (mesmo fornecedor, vencimento e valor) na planilha — este não foi lançado de novo.",
      },
      { status: 409 }
    );
  }

  return NextResponse.json({ ok: true, transactionId: transaction.id });
}
