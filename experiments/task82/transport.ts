import { request as post } from "node:https";

const endpoint = "https://wos-giftcode-api.centurygame.com/api/gift_code";
const contentType = "application/x-www-form-urlencoded";
const accept = "application/json, text/plain, */*";

// The provider owns the deadline. Node HTTPS sends a single request, without
// redirects, automatic retries or a shared connection pool.
export async function sendOnce(request: Request): Promise<Response> {
  try {
    const { headers, signal } = request;
    if (
      request.url !== endpoint ||
      request.method !== "POST" ||
      request.redirect !== "manual" ||
      headers.get("content-type") !== contentType ||
      headers.get("accept") !== accept ||
      request.bodyUsed ||
      signal.aborted
    )
      throw new Error("transport_guard");
    headers.forEach((_, name) => {
      if (name !== "content-type" && name !== "accept") throw new Error("transport_guard");
    });
    const body = Buffer.from(await request.arrayBuffer());
    if (!body.length || signal.aborted) throw new Error("transport_guard");
    return await new Promise<Response>((resolve, reject) => {
      const fail = () => reject(new Error("transport_unresolved"));
      const req = post(
        endpoint,
        {
          method: "POST",
          agent: false,
          signal,
          headers: {
            "Content-Type": contentType,
            "Content-Length": body.byteLength,
            Accept: accept,
          },
        },
        (res) => {
          res.on("error", fail);
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            if (status >= 201 && status <= 599) resolve(new Response(null, { status }));
            else fail();
            res.destroy();
            return;
          }
          const bytes = new Uint8Array(16_384);
          let size = 0;
          res.once("aborted", fail);
          res.once("close", () => {
            if (!res.complete) fail();
          });
          res.on("data", (chunk: Buffer) => {
            if (size + chunk.byteLength > bytes.length) {
              fail();
              res.destroy();
              return;
            }
            bytes.set(chunk, size);
            size += chunk.byteLength;
          });
          res.once("end", () => {
            if (!res.complete || signal.aborted) fail();
            else resolve(new Response(bytes.subarray(0, size)));
          });
        },
      );
      req.on("error", fail);
      req.end(body);
    });
  } catch {
    // Native errors can contain request data. Never propagate the original cause.
    throw new Error("transport_unresolved");
  }
}
