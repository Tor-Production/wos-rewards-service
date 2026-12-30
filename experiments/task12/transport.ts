import { request } from "node:https";
import { ENDPOINT, ExperimentStop, type WireRequest, type WireResponse } from "./probe.js";

function parseEnvelope(bytes: Buffer): unknown {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const envelope: unknown = JSON.parse(text);
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) return null;

  // JSON.parse keeps the last duplicate key, potentially replacing a failure with success.
  // Count top-level members in the validated JSON, skipping strings and nested values.
  // Comparing counts also catches equivalent spellings such as "code" and "\u0063ode".
  let depth = 0;
  let members = 0;
  for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:\s*)?|[{}[\]]/g)) {
    const [token, quoted, separator] = match;
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (quoted && separator && depth === 1) {
      members++;
      const key: unknown = JSON.parse(quoted);
      if (key === "code" || key === "err_code") {
        // JSON.parse can round 1e-400 to 0 or a fraction to a known error code.
        // Check the actual status token before interpreting the parsed number.
        const value = text.slice(match.index + token.length);
        if (!/^-?\d+\s*[,}]/.test(value)) return null;
      }
    }
  }
  return members === Object.keys(envelope).length ? envelope : null;
}

// Native HTTPS performs no redirect handling, SDK retry, cookie persistence, or authentication.
export function onePost(input: WireRequest): Promise<WireResponse> {
  if (input.url !== ENDPOINT || input.method !== "POST" || input.redirect !== "error")
    return Promise.reject(new ExperimentStop("transport_guard"));
  return new Promise((resolve, reject) => {
    const req = request(
      ENDPOINT,
      {
        method: "POST",
        agent: false,
        signal: input.signal,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(input.body),
          Accept: "application/json, text/plain, */*",
          Origin: "https://wos-giftcode.centurygame.com",
          Referer: "https://wos-giftcode.centurygame.com/",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // The status alone decides every non-200 outcome. Don't let a slow, oversized
        // or incomplete error page obscure the rejection or supply success fields.
        if (status !== 200) {
          resolve({ status, body: {} });
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16_384) {
            res.destroy();
            reject(new ExperimentStop("response_too_large"));
          } else chunks.push(chunk);
        });
        res.on("error", () => reject(new ExperimentStop("transport_unresolved")));
        res.on("end", () => {
          try {
            resolve({
              status,
              body: parseEnvelope(Buffer.concat(chunks)),
            });
          } catch {
            resolve({ status, body: null });
          }
        });
      },
    );
    req.on("error", () => reject(new ExperimentStop("transport_unresolved")));
    req.end(input.body);
  });
}
