export function normalizeDeliveryStatus(value: any): "pending" | "sent" | "delivered" | "read" | "failed" | null {
  const raw = String(value ?? "").toLowerCase().replace(/[-\s]/g, "_");
  if (!raw) return null;
  if (raw.includes("error") || ["failed", "failure"].includes(raw)) return "failed";
  if (["read", "read_ack", "played", "read_by_recipient"].includes(raw)) return "read";
  if (["delivered", "delivery_ack", "deliveryack", "delivery", "delivered_to_recipient"].includes(raw)) return "delivered";
  if (raw.includes("server_ack") || ["sent", "ack", "serverack"].includes(raw)) return "sent";
  if (["pending", "queued"].includes(raw)) return "pending";
  // Baileys WebMessageInfo.Status: ERROR=0, PENDING=1, SERVER_ACK=2,
  // DELIVERY_ACK=3, READ=4, PLAYED=5. Unknown values prove no delivery.
  if (!/^[0-5]$/.test(raw)) return null;
  const n = Number(raw);
  if (n === 0) return "failed";
  if (n === 1) return "pending";
  if (n === 2) return "sent";
  if (n === 3) return "delivered";
  if (n === 4 || n === 5) return "read";
  return null;
}


/** Em messages.update o keyId do WhatsApp é diferente do messageId interno da Evolution. */
export function deliveryMessageId(value: any): string | null {
  const ids = [
    value?.keyId, value?.data?.keyId, value?.key?.id, value?.message?.key?.id,
    value?.data?.key?.id, value?.data?.message?.key?.id,
    value?.messageId, value?.data?.messageId, value?.id,
  ];
  return ids.find(id => typeof id === "string" && id.trim())?.trim() || null;
}

/** Lista fixa usada também na condição do UPDATE para suportar eventos concorrentes. */
export function deliveryPredecessors(status: string): string[] {
  if (status === "read") return ["pending", "sent", "failed", "delivered"];
  if (status === "delivered") return ["pending", "sent", "failed"];
  if (status === "failed") return ["pending", "sent"];
  if (status === "sent") return ["pending"];
  return [];
}
