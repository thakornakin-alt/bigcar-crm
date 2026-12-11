import { NextResponse } from "next/server";
import { catalogDryRunStatus, deferCatalogRefresh } from "@/lib/chatfuel-catalog-server";
import { RequestAuthError, requireAdmin } from "@/lib/request-user";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function failure(error: unknown) {
  const status = error instanceof RequestAuthError ? error.status : 503;
  return NextResponse.json({ error: "Catalog dry run unavailable" }, { status });
}

export async function GET() {
  try {
    await requireAdmin();
    return NextResponse.json(await catalogDryRunStatus(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  try {
    await requireAdmin();
    const host = request.headers.get("host");
    const protocol = new URL(request.url).protocol;
    if (!host || request.headers.get("origin") !== `${protocol}//${host}`) {
      return NextResponse.json({ error: "Catalog dry run requires a same-origin request" }, { status: 403 });
    }
    const { enabled } = await catalogDryRunStatus();
    if (!enabled) return NextResponse.json({ enabled: false }, { status: 409 });
    deferCatalogRefresh(undefined, false, true);
    return NextResponse.json({ queued: true }, { status: 202 });
  } catch (error) {
    return failure(error);
  }
}
