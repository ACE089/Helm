import type { MascotView } from "./stage";

export function drawMascots(ctx: CanvasRenderingContext2D, views: readonly MascotView[], width: number, height: number, dark: boolean, lift = 0) {
  ctx.clearRect(0, 0, width, height);
  height -= lift;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, height);
  ctx.clip();
  for (const { pack, x, dy, flip, draw } of views) {
    const { cell } = pack;
    const colors = dark ? pack.colors.dark : pack.colors.light;
    const left = Math.round((x - (pack.width * cell) / 2) / cell) * cell;
    const top = height - (pack.height - dy) * cell;
    let color = -1;
    for (const layer of draw) {
      for (const run of layer.runs) {
        let column = (layer.flip ? pack.width - run.x - run.w : run.x) + layer.dx;
        if (flip) column = pack.width - column - run.w;
        if (run.color !== color) ctx.fillStyle = colors[(color = run.color)];
        ctx.fillRect(left + column * cell, top + (run.y + layer.dy) * cell, run.w * cell, cell);
      }
    }
  }
  ctx.restore();
}
