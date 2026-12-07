import type { Frame } from '../../shared/protocol.ts';

export function drawFrame(ctx: CanvasRenderingContext2D, frame: Frame, images: ReadonlyMap<string, ImageBitmap>) {
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  for (const command of frame.draw) {
    switch (command.op) {
      case 'rect':
        ctx.fillStyle = command.color;
        ctx.fillRect(command.x, command.y, command.w, command.h);
        break;
      case 'circle':
        ctx.fillStyle = command.color;
        ctx.beginPath();
        ctx.arc(command.x, command.y, command.r, 0, Math.PI * 2);
        ctx.fill();
        break;
      case 'line':
        ctx.strokeStyle = command.color;
        ctx.lineWidth = command.width;
        ctx.beginPath();
        ctx.moveTo(command.x1, command.y1);
        ctx.lineTo(command.x2, command.y2);
        ctx.stroke();
        break;
      case 'text':
        ctx.fillStyle = command.color;
        ctx.font = `${command.size}px system-ui, sans-serif`;
        ctx.fillText(command.text, command.x, command.y);
        break;
      case 'image': {
        const image = images.get(command.assetId);
        if (image) ctx.drawImage(image, command.x, command.y, command.w, command.h);
        break;
      }
    }
  }
}
