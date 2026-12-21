import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { inngest } from "@/lib/inngest/client";
import { receiveUpload } from "@/lib/uploads/receiveUpload";

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  }

  const received = await receiveUpload(request, session, "INVOICES");
  if ("response" in received) return received.response;

  await inngest.send({
    name: "document/uploaded",
    data: { documentId: received.documentId, observation: received.observation },
  });

  return NextResponse.json({ documentId: received.documentId });
}
