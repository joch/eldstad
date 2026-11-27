export const avatarTypes = ["image/png", "image/jpeg", "image/webp"];
const avatarSize = 192;
const avatarSourceMaxBytes = 20 * 1024 * 1024;

export class AvatarPreparationError extends Error {}

export async function prepareAvatar(file: File, signal: AbortSignal, fit: "cover" | "contain" = "cover"): Promise<Blob> {
  const supported = file.type ? avatarTypes.includes(file.type) : /\.(png|jpe?g|webp)$/i.test(file.name);
  if (!supported || file.size === 0) throw new AvatarPreparationError("Choose a PNG, JPEG, or WebP image.");
  if (file.size > avatarSourceMaxBytes) throw new AvatarPreparationError("Choose an image under 20 MB.");

  const image = new Image();
  const source = URL.createObjectURL(file);
  image.src = source;
  try {
    await image.decode().catch(() => { throw new AvatarPreparationError("Could not read this image. Try another file."); });
    signal.throwIfAborted();
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height) throw new AvatarPreparationError("Could not read this image. Try another file.");
    const canvas = document.createElement("canvas");
    canvas.width = avatarSize;
    canvas.height = avatarSize;
    const context = canvas.getContext("2d");
    if (!context) throw new AvatarPreparationError("Could not prepare this image. Try another file.");
    if (fit === "contain") {
      const scale = avatarSize / Math.max(width, height);
      const scaledWidth = width * scale;
      const scaledHeight = height * scale;
      context.drawImage(image, (avatarSize - scaledWidth) / 2, (avatarSize - scaledHeight) / 2, scaledWidth, scaledHeight);
    } else {
      const side = Math.min(width, height);
      context.drawImage(image, (width - side) / 2, (height - side) / 2, side, side, 0, 0, avatarSize, avatarSize);
    }
    const output = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!output) throw new AvatarPreparationError("Could not prepare this image. Try another file.");
    return output;
  } finally {
    URL.revokeObjectURL(source);
  }
}
