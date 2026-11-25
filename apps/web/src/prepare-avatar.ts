export const avatarTypes = ["image/png", "image/jpeg", "image/webp"];
const avatarSize = 192;
const avatarSourceMaxBytes = 20 * 1024 * 1024;

export class AvatarPreparationError extends Error {}

export async function prepareAvatar(file: File, signal: AbortSignal): Promise<Blob> {
  const supported = file.type ? avatarTypes.includes(file.type) : /\.(png|jpe?g|webp)$/i.test(file.name);
  if (!supported || file.size === 0) throw new AvatarPreparationError("Choose a PNG, JPEG, or WebP image.");
  if (file.size > avatarSourceMaxBytes) throw new AvatarPreparationError("Choose an image under 20 MB.");

  const image = new Image();
  const source = URL.createObjectURL(file);
  image.src = source;
  try {
    await image.decode().catch(() => { throw new AvatarPreparationError("Could not read this image. Try another file."); });
    signal.throwIfAborted();
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    if (side === 0) throw new AvatarPreparationError("Could not read this image. Try another file.");
    const canvas = document.createElement("canvas");
    canvas.width = avatarSize;
    canvas.height = avatarSize;
    const context = canvas.getContext("2d");
    if (!context) throw new AvatarPreparationError("Could not prepare this image. Try another file.");
    context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2,
      side, side, 0, 0, avatarSize, avatarSize);
    const output = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!output) throw new AvatarPreparationError("Could not prepare this image. Try another file.");
    return output;
  } finally {
    URL.revokeObjectURL(source);
  }
}
