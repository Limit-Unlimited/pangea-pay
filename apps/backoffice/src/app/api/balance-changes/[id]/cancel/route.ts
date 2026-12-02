import { NextRequest } from "next/server";
import { decideBalanceChange } from "@/lib/accounts/balance-changes";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return decideBalanceChange(req, id, "cancelled");
}
