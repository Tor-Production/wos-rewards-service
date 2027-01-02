import type { TdlibCodeEvent } from "../../src/discovery/tdlib";
import { redeemNextGift, type SingleAttempt } from "../../src/telegram-rest/next-gift";
import type { claimFiles, Observation } from "./files";
import { verifyInbox } from "./inbox";

type Fixture = Pick<SingleAttempt, "player" | "now" | "client"> & {
  files: ReturnType<typeof claimFiles>;
  readInbox: () => Promise<unknown>;
  readRegistry: SingleAttempt["check"];
};

// Offline regression harness only. No credential lookup, network or live entry point.
export async function rehearse(pinned: TdlibCodeEvent, input: Fixture) {
  const { files, player, now, client } = input;
  const observation: Observation = { phase: "reserved", httpStatus: null };
  const result = await redeemNextGift(pinned, {
    player,
    now,
    check: async () => {
      // The inbox may be slow. Read mutable registration and State last.
      const inbox = await input.readInbox();
      return verifyInbox(await input.readRegistry(), inbox);
    },
    reserve: files.reserve,
    client: {
      sign: (data) => {
        observation.phase = "signing";
        return client.sign(data);
      },
      send: async (request) => {
        observation.phase = "transport";
        const response = await client.send(request);
        observation.phase = "response";
        const status = response.status;
        if (Number.isInteger(status) && status >= 100 && status <= 599)
          observation.httpStatus = status;
        return response;
      },
    },
  });
  if (result !== "recheck") files.finish(result, observation);
  return result;
}
