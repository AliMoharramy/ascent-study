import { getDb } from "@/db/client";
import { qaIsolationAttestation } from "@/server/qaIsolation";

export const dynamic = "force-dynamic";
export const GET = (req: Request) => qaIsolationAttestation(req, getDb);
