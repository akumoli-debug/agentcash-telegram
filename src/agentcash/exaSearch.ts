import { z } from "zod";

export const EXA_SEARCH_URL = "https://api.exa.ai/search";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const paymentChallenge = z.object({
  x402Version: z.literal(2),
  accepts: z.array(z.object({ network: z.string() }).passthrough())
});
const baseUsdcOffer = z.object({
  scheme: z.literal("exact"),
  network: z.literal("eip155:8453"),
  asset: z.string().refine(asset => asset.toLowerCase() === BASE_USDC.toLowerCase()),
  amount: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().safe().positive())
});

export async function quoteExaSearch(body: Record<string, unknown>, timeoutMs: number): Promise<number> {
  const response = await fetch(EXA_SEARCH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (response.status !== 402) throw new Error("Exa did not return a payment challenge");

  const header = response.headers.get("payment-required");
  const challenge = paymentChallenge.parse(
    header ? JSON.parse(Buffer.from(header, "base64").toString("utf8")) : await response.json()
  );
  // The pinned AgentCash CLI selects the first offer on the requested network.
  const offer = challenge.accepts.find(requirement => requirement.network === "eip155:8453");
  return baseUsdcOffer.parse(offer).amount;
}
