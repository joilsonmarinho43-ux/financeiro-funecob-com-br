import { describe, expect, it } from "vitest";
import { deliveryMessageId, deliveryPredecessors, normalizeDeliveryStatus } from "../../supabase/functions/_shared/deliveryStatus";

describe("Confirmação de entrega do WhatsApp", () => {
  it("prioriza o identificador do WhatsApp no formato da Evolution 2.4", () => {
    expect(deliveryMessageId({ keyId: "out", messageId: "db", id: "receipt" })).toBe("out");
    expect(deliveryMessageId({ data: { keyId: "out", messageId: "db" } })).toBe("out");
  });
  it("mantém os formatos antigos sem aceitar IDs vazios", () => {
    expect(deliveryMessageId({ key: { id: "original" } })).toBe("original");
    expect(deliveryMessageId({ messageId: "other" })).toBe("other");
    expect(deliveryMessageId({ keyId: "   " })).toBeNull();
  });
  it.each([["DELIVERY_ACK", "delivered"], ["READ", "read"], [3, "delivered"], [4, "read"]])(
    "interpreta o retorno %s", (raw, state) => expect(normalizeDeliveryStatus(raw)).toBe(state),
  );
  it.each(["UNDELIVERED", "unread", " ", false, null, undefined])(
    "não inventa confirmação para %s", value => expect(normalizeDeliveryStatus(value)).toBeNull(),
  );
  it("mantém a confirmação mais avançada mesmo com eventos repetidos ou atrasados", () => {
    let current = "sent";
    for (const incoming of ["delivered", "read", "read", "sent", "delivered", "failed"]) {
      if (deliveryPredecessors(incoming).includes(current)) current = incoming;
    }
    expect(current).toBe("read");
    expect(deliveryPredecessors("sent")).not.toContain("delivered");
    expect(deliveryPredecessors("failed")).not.toContain("delivered");
  });
});
