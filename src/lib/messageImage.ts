import type { supabase } from "@/integrations/supabase/client";
import type { Tables } from "@/integrations/supabase/types";

const maxBytes = 2 * 1024 * 1024;
type Bucket = ReturnType<typeof supabase.storage.from>;
type Organization = Tables<"organizations">;

export function storedPhotoName(value: string) {
  return /^message-[a-z0-9_.-]+\.(png|jpe?g)$/i.test(value);
}

function ensurePhoto(blob: Blob) {
  if (blob.size < 1 || blob.size > maxBytes) throw new Error("A foto precisa ter até 2 MB após o ajuste.");
}

function encode(canvas: HTMLCanvasElement, type: string, quality: number) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(new Error("Falha ao converter a foto. Use JPG ou PNG.")), type, quality,
  ));
}

// Read the file while the phone's temporary file handle is still available.
// Decode and re-encode locally, without preserving camera metadata.
export async function prepareMessagePhoto(file: File): Promise<File> {
  if (!/^(image\/(png|jpeg|jpg|webp))$/i.test(file.type) &&
      !(file.type === "" && /\.(png|jpe?g|webp)$/i.test(file.name))) {
    throw new Error("Escolha uma foto JPG, PNG ou WebP.");
  }
  if (!file.size || file.size > 25 * 1024 * 1024) throw new Error("Use uma foto de até 25 MB que não esteja vazia.");
  const image = new Image();
  const url = URL.createObjectURL(new Blob([await file.arrayBuffer()], { type: file.type }));
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Não foi possível abrir a foto. Escolha outra imagem."));
      image.src = url;
    });
    const { naturalWidth: w, naturalHeight: h } = image;
    if (!w || !h) throw new Error("Imagem inválida.");
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("O navegador não conseguiu preparar a imagem.");
    for (const edge of [1800, 1400, 1024]) {
      const scale = Math.min(1, edge / Math.max(w, h));
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      if (edge === 1800 && /png|webp/i.test(file.type || file.name)) {
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        const png = await encode(canvas, "image/png", 1);
        if (png.size && png.size <= maxBytes) return new File([png], "mensagem.png", { type: png.type });
      }
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const jpg = await encode(canvas, "image/jpeg", edge === 1800 ? 0.88 : 0.8);
      if (jpg.size && jpg.size <= maxBytes) return new File([jpg], "mensagem.jpg", { type: jpg.type });
    }
    throw new Error("A foto ainda passa de 2 MB. Escolha uma imagem menor.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function readMessagePhoto(bucket: Bucket, org: string, name: string, original?: ArrayBuffer) {
  if (!org || !storedPhotoName(name)) throw new Error("Nome da imagem inválido.");
  const path = `${org}/${name}`;
  const { data, error } = await bucket.download(path);
  if (error || !data) throw new Error("Não foi possível abrir a foto armazenada. Tente novamente.");
  ensurePhoto(data);
  const bytes = new Uint8Array(await data.arrayBuffer());
  if (!(bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) &&
      !(bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71)) {
    throw new Error("A foto armazenada não é JPG nem PNG.");
  }
  if (original) {
    const expected = new Uint8Array(original);
    if (expected.length !== bytes.length || !expected.every((v, i) => bytes[i] === v)) {
      throw new Error("A foto recebida está incompleta. Tente novamente.");
    }
  }
  const url = bucket.getPublicUrl(path).data.publicUrl;
  if (new URL(url).pathname !== "/storage/v1/object/public/logos/" + path) {
    throw new Error("Não foi possível confirmar o endereço da foto.");
  }
  return url;
}

export async function uploadMessagePhoto(bucket: Bucket, org: string, file: File) {
  ensurePhoto(file);
  const bytes = await file.arrayBuffer();
  const name = `message-${crypto.randomUUID()}.${file.type === "image/png" ? "png" : "jpg"}`;
  const { error } = await bucket.upload(`${org}/${name}`, bytes, {
    upsert: false, contentType: file.type,
  });
  if (error) throw new Error("Falha no envio da foto. Confira a conexão e a permissão da empresa.");
  return readMessagePhoto(bucket, org, name, bytes);
}

export function verifyOrganization(saved: Organization | null, org: string, changes: Partial<Organization>) {
  if (!saved || saved.id !== org ||
      !Object.entries(changes).every(([key, value]) => saved[key as keyof Organization] === value)) {
    throw new Error("A empresa mudou ou o banco não confirmou a gravação. Reabra a tela e confira os dados.");
  }
  return saved;
}
